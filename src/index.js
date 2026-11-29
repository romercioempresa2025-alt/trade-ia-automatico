
const OKX = "https://www.okx.com/api/v5";

const DEFAULT_DATA = {
  robotEnabled: false,
  state: {
    balance: 1000,
    initialBalance: 1000,
    position: null,
    history: [],
    lastSignal: "AGUARDAR",
    decision: "Aguardando análise",
    score: 0,
    price: 0,
    candles: [],
    candles15: [],
    lastCandleTime: 0,
    lastCandle15Time: 0,
    lastError: null,
    lastUpdatedAt: 0
  },
  settings: {
    positionFraction: 0.10,
    stopPct: 0.01,
    targetPct: 0.015,
    feePct: 0.001,
    minVolumeRatio: 1.2
  },
  lastHeartbeat: 0
};

export class TradeState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.data = null;
  }

  async getData() {
    if (!this.data) {
      const stored = await this.ctx.storage.get("data");
      this.data = stored || structuredClone(DEFAULT_DATA);

      this.data.state = {
        ...DEFAULT_DATA.state,
        ...(this.data.state || {})
      };

      this.data.settings = {
        ...DEFAULT_DATA.settings,
        ...(this.data.settings || {})
      };

      if (typeof this.data.robotEnabled !== "boolean") {
        this.data.robotEnabled = false;
      }

      if (typeof this.data.lastHeartbeat !== "number") {
        this.data.lastHeartbeat = 0;
      }
    }

    return this.data;
  }

  async save() {
    await this.ctx.storage.put("data", this.data);
  }

  async fetch(request) {
    const url = new URL(request.url);

    try {
      if (request.method === "GET" && url.pathname === "/api/state") {
        return this.json(await this.getStatus());
      }

      if (request.method === "POST" && url.pathname === "/api/start") {
        return await this.start();
      }

      if (request.method === "POST" && url.pathname === "/api/stop") {
        return await this.stop();
      }

      if (request.method === "POST" && url.pathname === "/api/heartbeat") {
        return await this.heartbeat();
      }

      if (request.method === "POST" && url.pathname === "/api/reset") {
        return await this.reset();
      }

      return this.json({ error: "Rota não encontrada" }, 404);

    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : String(error);

      return this.json({ error: message }, 500);
    }
  }

  json(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      }
    });
  }

  async getStatus() {
    const d = await this.getData();

    return {
      ...d.state,
      robotEnabled: d.robotEnabled,
      positionMonitoring: d.robotEnabled && !!d.state.position,
      settings: d.settings,
      candleCount5m: d.state.candles.length,
      candleCount15m: d.state.candles15.length,
      lastHeartbeat: d.lastHeartbeat
    };
  }

  async start() {
    const d = await this.getData();

    d.robotEnabled = true;
    d.lastHeartbeat = Date.now();
    d.state.lastError = null;
    d.state.decision = "Conectando à OKX e carregando candles...";

    await this.save();

    try {
      await this.updateMarket();

      const s = d.state;

      if (
        s.candles.length < 60 ||
        s.candles15.length < 60 ||
        s.price <= 0
      ) {
        throw new Error(
          `Dados insuficientes da OKX (5m: ${s.candles.length}; 15m: ${s.candles15.length}; preço: ${s.price}).`
        );
      }

      await this.analyze();

      await this.ctx.storage.setAlarm(Date.now() + 10000);
      await this.save();

      return this.json({
        success: true,
        state: await this.getStatus()
      });

    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : String(error);

      d.robotEnabled = false;
      d.state.lastSignal = "AGUARDAR";
      d.state.lastError = message;
      d.state.decision = `Não foi possível iniciar: ${message}`;

      await this.save();

      return this.json({
        success: false,
        error: message,
        state: await this.getStatus()
      }, 502);
    }
  }

  async stop() {
    const d = await this.getData();

    d.robotEnabled = false;

    d.state.decision = d.state.position
      ? "Robô desligado; posição simulada mantida sem monitoramento"
      : "Robô desligado";

    await this.save();

    return this.json({
      success: true,
      state: await this.getStatus()
    });
  }

  async heartbeat() {
    const d = await this.getData();

    if (d.robotEnabled) {
      d.lastHeartbeat = Date.now();
      await this.save();
    }

    return this.json({ success: true });
  }

  async reset() {
    const d = await this.getData();

    d.robotEnabled = false;
    d.state.balance = d.state.initialBalance;
    d.state.position = null;
    d.state.history = [];
    d.state.lastSignal = "AGUARDAR";
    d.state.decision = "Simulador reiniciado";
    d.state.score = 0;
    d.state.lastError = null;
    d.state.price = 0;
    d.state.candles = [];
    d.state.candles15 = [];
    d.state.lastCandleTime = 0;
    d.state.lastCandle15Time = 0;
    d.state.lastUpdatedAt = 0;
    d.lastHeartbeat = 0;

    await this.save();

    return this.json({
      success: true,
      state: await this.getStatus()
    });
  }

  async loadCandles(interval, limit = 200) {
    const url = new URL(`${OKX}/market/candles`);

    url.searchParams.set("instId", "BTC-USDT");
    url.searchParams.set("bar", interval);
    url.searchParams.set("limit", String(limit));

    const response = await fetch(url.toString(), {
      headers: { "Accept": "application/json" },
      signal: AbortSignal.timeout(12000)
    });

    if (!response.ok) {
      throw new Error(
        `OKX retornou erro HTTP ${response.status} ao buscar candles de ${interval}.`
      );
    }

    const payload = await response.json();

    if (payload.code !== "0" || !Array.isArray(payload.data)) {
      throw new Error(
        `Erro da OKX nos candles de ${interval}: ${payload.msg || payload.code || "resposta inválida"}.`
      );
    }

    return payload.data
      .filter(row => Array.isArray(row) && row[8] === "1")
      .map(row => ({
        time: Number(row[0]),
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5])
      }))
      .filter(c =>
        Number.isFinite(c.time) &&
        Number.isFinite(c.open) &&
        Number.isFinite(c.high) &&
        Number.isFinite(c.low) &&
        Number.isFinite(c.close) &&
        Number.isFinite(c.volume) &&
        c.close > 0
      )
      .sort((a, b) => a.time - b.time);
  }

  async getPrice() {
    const url = new URL(`${OKX}/market/ticker`);
    url.searchParams.set("instId", "BTC-USDT");

    const response = await fetch(url.toString(), {
      headers: { "Accept": "application/json" },
      signal: AbortSignal.timeout(12000)
    });

    if (!response.ok) {
      throw new Error(
        `OKX retornou erro HTTP ${response.status} ao consultar o preço.`
      );
    }

    const payload = await response.json();

    if (
      payload.code !== "0" ||
      !Array.isArray(payload.data) ||
      !payload.data.length
    ) {
      throw new Error(
        `Erro da OKX ao consultar preço: ${payload.msg || payload.code || "resposta inválida"}.`
      );
    }

    const price = Number(payload.data[0].last);

    if (!Number.isFinite(price) || price <= 0) {
      throw new Error("A OKX retornou um preço inválido para BTC/USDT.");
    }

    return price;
  }

  async updateMarket() {
    const d = await this.getData();

    const [candles5m, candles15m, price] = await Promise.all([
      this.loadCandles("5m", 200),
      this.loadCandles("15m", 200),
      this.getPrice()
    ]);

    d.state.candles = candles5m;
    d.state.candles15 = candles15m;
    d.state.price = price;

    d.state.lastCandleTime = candles5m.length
      ? candles5m[candles5m.length - 1].time
      : 0;

    d.state.lastCandle15Time = candles15m.length
      ? candles15m[candles15m.length - 1].time
      : 0;

    d.state.lastUpdatedAt = Date.now();
    d.state.lastError = null;

    await this.save();
  }

  ema(values, period) {
    if (!Array.isArray(values) || values.length < period) {
      return null;
    }

    const multiplier = 2 / (period + 1);

    let result = values
      .slice(0, period)
      .reduce((sum, value) => sum + value, 0) / period;

    for (let i = period; i < values.length; i++) {
      result = (values[i] - result) * multiplier + result;
    }

    return result;
  }

  rsi(values, period = 14) {
    if (!Array.isArray(values) || values.length <= period) {
      return null;
    }

    let gains = 0;
    let losses = 0;

    for (let i = values.length - period; i < values.length; i++) {
      const change = values[i] - values[i - 1];

      if (change > 0) {
        gains += change;
      } else {
        losses -= change;
      }
    }

    const averageGain = gains / period;
    const averageLoss = losses / period;

    if (averageLoss === 0) {
      return averageGain === 0 ? 50 : 100;
    }

    const rs = averageGain / averageLoss;

    return 100 - 100 / (1 + rs);
  }

  analyzeIndicators(candles) {
    if (!Array.isArray(candles) || candles.length < 60) {
      return null;
    }

    const closes = candles.map(c => c.close);
    const volumes = candles.map(c => c.volume);

    const ema9 = this.ema(closes, 9);
    const ema21 = this.ema(closes, 21);
    const ema20 = this.ema(closes, 20);
    const ema50 = this.ema(closes, 50);
    const rsi = this.rsi(closes, 14);

    const recentVolume = volumes.slice(-20);

    const averageVolume =
      recentVolume.reduce((sum, value) => sum + value, 0) /
      recentVolume.length;

    const volumeRatio = averageVolume > 0
      ? volumes[volumes.length - 1] / averageVolume
      : 0;

    const previousHigh = candles[candles.length - 2].high;
    const currentClose = closes[closes.length - 1];

    return {
      ema9,
      ema21,
      ema20,
      ema50,
      rsi,
      volumeRatio,
      previousHigh,
      currentClose,
      bullish: ema9 > ema21 && ema20 > ema50,
      macdPositive: ema9 > ema21,
      breakout: currentClose > previousHigh
    };
  }

  async analyze() {
    const d = await this.getData();
    const s = d.state;

    const indicators = this.analyzeIndicators(s.candles);
    const indicators15 = this.analyzeIndicators(s.candles15);

    if (!indicators || !indicators15) {
      s.lastSignal = "AGUARDAR";
      s.score = 0;
      s.decision = "Aguardando candles suficientes para os indicadores";
      await this.save();
      return;
    }

    const checks = [
      indicators.bullish,
      indicators15.bullish,
      indicators.rsi >= 50 && indicators.rsi <= 65,
      indicators.macdPositive,
      indicators.volumeRatio >= d.settings.minVolumeRatio,
      indicators.breakout
    ];

    s.score = checks.filter(Boolean).length;
    s.lastSignal = checks.every(Boolean) ? "COMPRA" : "AGUARDAR";

    s.decision = checks.every(Boolean)
      ? "Todos os critérios de compra foram atendidos"
      : "Critérios conservadores não atendidos";

    if (d.robotEnabled && s.lastSignal === "COMPRA" && !s.position) {
      await this.openPosition();
    }

    await this.save();
  }

  async openPosition() {
    const d = await this.getData();
    const s = d.state;

    if (s.position || !d.robotEnabled) {
      return;
    }

    const price = s.price > 0 ? s.price : await this.getPrice();
    const investment = s.balance * d.settings.positionFraction;

    if (!Number.isFinite(investment) || investment <= 0 || price <= 0) {
      return;
    }

    if (s.balance < investment * (1 + d.settings.feePct)) {
      return;
    }

    const quantity = investment / price;
    const fee = investment * d.settings.feePct;

    s.balance -= investment + fee;

    s.position = {
      entry: price,
      quantity,
      investment,
      entryFee: fee,
      stop: price * (1 - d.settings.stopPct),
      target: price * (1 + d.settings.targetPct),
      openedAt: Date.now()
    };

    s.decision = "Compra simulada aberta";

    await this.save();
  }

  async monitorPosition() {
    const d = await this.getData();
    const s = d.state;

    if (!d.robotEnabled || !s.position) {
      return;
    }

    const price = await this.getPrice();
    s.price = price;

    const p = s.position;

    if (price <= p.stop) {
      await this.closePosition(price, "STOP LOSS");
    } else if (price >= p.target) {
      await this.closePosition(price, "ALVO");
    }
  }

  async closePosition(price, reason) {
    const d = await this.getData();
    const s = d.state;
    const p = s.position;

    if (!p) {
      return;
    }

    const gross = p.quantity * price;
    const exitFee = gross * d.settings.feePct;

    const result =
      gross - exitFee - p.investment - (p.entryFee || 0);

    s.balance += gross - exitFee;

    s.history.unshift({
      entry: p.entry,
      exit: price,
      quantity: p.quantity,
      investment: p.investment,
      result,
      reason,
      openedAt: p.openedAt,
      closedAt: Date.now()
    });

    s.history = s.history.slice(0, 50);
    s.position = null;
    s.decision = `${reason} executado na simulação`;

    await this.save();
  }

  async alarm() {
    const d = await this.getData();

    if (!d.robotEnabled) {
      return;
    }

    if (Date.now() - d.lastHeartbeat > 30000) {
      d.robotEnabled = false;
      d.state.decision = "Robô pausado: heartbeat não recebido";
      await this.save();
      return;
    }

    try {
      await this.monitorPosition();

      const [latest5m, latest15m, price] = await Promise.all([
        this.loadCandles("5m", 5),
        this.loadCandles("15m", 5),
        this.getPrice()
      ]);

      d.state.price = price;

      const candle5m = latest5m[latest5m.length - 1];

      if (candle5m && candle5m.time > d.state.lastCandleTime) {
        d.state.candles = await this.loadCandles("5m", 200);

        d.state.lastCandleTime = d.state.candles.length
          ? d.state.candles[d.state.candles.length - 1].time
          : d.state.lastCandleTime;

        await this.analyze();
      }

      const candle15m = latest15m[latest15m.length - 1];

      if (candle15m && candle15m.time > d.state.lastCandle15Time) {
        d.state.candles15 = await this.loadCandles("15m", 200);

        d.state.lastCandle15Time = d.state.candles15.length
          ? d.state.candles15[d.state.candles15.length - 1].time
          : d.state.lastCandle15Time;

        await this.analyze();
      }

      d.state.lastUpdatedAt = Date.now();
      d.state.lastError = null;

      await this.save();

    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : String(error);

      d.state.lastError = message;
      d.state.decision = `Erro ao atualizar mercado: ${message}`;

      await this.save();
    }

    if (d.robotEnabled) {
      await this.ctx.storage.setAlarm(Date.now() + 10000);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const id = env.TRADE_STATE.idFromName("trade-main");
      const stub = env.TRADE_STATE.get(id);

      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  }
};
