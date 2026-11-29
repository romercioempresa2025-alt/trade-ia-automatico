
const BINANCE = "https://api.binance.com/api/v3";

export class TradeState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.data = null;
  }

  async getData() {
    if (!this.data) {
      this.data = await this.ctx.storage.get("data") || {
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
          lastCandle15Time: 0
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
    }
    return this.data;
  }

  async save() {
    await this.ctx.storage.put("data", this.data);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method;

    try {
      if (method === "GET" && url.pathname === "/api/state") {
        return this.json(await this.getStatus());
      }

      if (method === "POST" && url.pathname === "/api/start") {
        return this.start();
      }

      if (method === "POST" && url.pathname === "/api/stop") {
        return this.stop();
      }

      if (method === "POST" && url.pathname === "/api/heartbeat") {
        return this.heartbeat();
      }

      if (method === "POST" && url.pathname === "/api/reset") {
        return this.reset();
      }

      return this.json({ error: "Rota não encontrada" }, 404);
    } catch (error) {
      return this.json({ error: error.message }, 500);
    }
  }

  json(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" }
    });
  }

  async getStatus() {
    const d = await this.getData();
    return {
      ...d.state,
      robotEnabled: d.robotEnabled,
      positionMonitoring: d.robotEnabled && !!d.state.position,
      settings: d.settings
    };
  }

  async start() {
    const d = await this.getData();
    d.robotEnabled = true;
    d.lastHeartbeat = Date.now();

    await this.updateMarket();
    await this.analyze();
    await this.ctx.storage.setAlarm(Date.now() + 10000);
    await this.save();

    return this.json({ success: true, state: await this.getStatus() });
  }

  async stop() {
    const d = await this.getData();
    d.robotEnabled = false;
    await this.save();
    return this.json({ success: true, state: await this.getStatus() });
  }

  async heartbeat() {
    const d = await this.getData();
    d.lastHeartbeat = Date.now();
    await this.save();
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
    await this.save();
    return this.json({ success: true, state: await this.getStatus() });
  }

  async loadCandles(interval, limit = 200) {
    const response = await fetch(
      `${BINANCE}/klines?symbol=BTCUSDT&interval=${interval}&limit=${limit}`
    );

    if (!response.ok) {
      throw new Error("Falha ao consultar candles da Binance");
    }

    const rows = await response.json();

    return rows.slice(0, -1).map(row => ({
      time: row[0],
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5])
    }));
  }

  async getPrice() {
    const response = await fetch(
      `${BINANCE}/ticker/price?symbol=BTCUSDT`
    );

    if (!response.ok) {
      throw new Error("Falha ao consultar preço do Bitcoin");
    }

    const data = await response.json();
    return Number(data.price);
  }

  async updateMarket() {
    const d = await this.getData();
    d.state.candles = await this.loadCandles("5m");
    d.state.candles15 = await this.loadCandles("15m");
    d.state.price = await this.getPrice();

    if (d.state.candles.length) {
      d.state.lastCandleTime =
        d.state.candles[d.state.candles.length - 1].time;
    }

    if (d.state.candles15.length) {
      d.state.lastCandle15Time =
        d.state.candles15[d.state.candles15.length - 1].time;
    }

    await this.save();
  }

  ema(values, period) {
    if (values.length < period) return null;

    const multiplier = 2 / (period + 1);
    let result = values.slice(0, period)
      .reduce((a, b) => a + b, 0) / period;

    for (let i = period; i < values.length; i++) {
      result = (values[i] - result) * multiplier + result;
    }

    return result;
  }

  rsi(values, period = 14) {
    if (values.length <= period) return null;

    let gains = 0;
    let losses = 0;

    for (let i = values.length - period; i < values.length; i++) {
      const change = values[i] - values[i - 1];
      if (change > 0) gains += change;
      else losses -= change;
    }

    if (losses === 0) return 100;

    const averageGain = gains / period;
    const averageLoss = losses / period;
    const rs = averageGain / averageLoss;

    return 100 - 100 / (1 + rs);
  }

  analyzeIndicators(candles) {
    if (!candles || candles.length < 60) return null;

    const closes = candles.map(c => c.close);
    const volumes = candles.map(c => c.volume);

    const ema9 = this.ema(closes, 9);
    const ema21 = this.ema(closes, 21);
    const ema20 = this.ema(closes, 20);
    const ema50 = this.ema(closes, 50);
    const rsi = this.rsi(closes, 14);

    const recentVolume = volumes.slice(-20);
    const averageVolume =
      recentVolume.reduce((a, b) => a + b, 0) / recentVolume.length;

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
      s.decision = "Aguardando indicadores suficientes";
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

    const price = await this.getPrice();
    const investment = s.balance * d.settings.positionFraction;

    if (investment <= 0 || price <= 0) return;

    const quantity = investment / price;
    const fee = investment * d.settings.feePct;

    s.balance -= investment + fee;

    s.position = {
      entry: price,
      quantity,
      investment,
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

    if (!d.robotEnabled || !s.position) return;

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

    if (!p) return;

    const gross = p.quantity * price;
    const fee = gross * d.settings.feePct;
    const result = gross - fee - p.investment;

    s.balance += gross - fee;

    s.history.unshift({
      entry: p.entry,
      exit: price,
      quantity: p.quantity,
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

    if (!d.robotEnabled) return;

    if (Date.now() - d.lastHeartbeat > 30000) {
      d.robotEnabled = false;
      await this.save();
      return;
    }

    try {
      await this.monitorPosition();

      const latest = await this.loadCandles("5m", 5);
      const latestCandle = latest[latest.length - 1];

      if (
        latestCandle &&
        latestCandle.time > d.state.lastCandleTime
      ) {
        d.state.candles = await this.loadCandles("5m", 200);
        d.state.lastCandleTime =
          d.state.candles[d.state.candles.length - 1].time;

        await this.analyze();
      }

      const latest15 = await this.loadCandles("15m", 5);
      const latestCandle15 = latest15[latest15.length - 1];

      if (
        latestCandle15 &&
        latestCandle15.time > d.state.lastCandle15Time
      ) {
        d.state.candles15 = await this.loadCandles("15m", 200);
        d.state.lastCandle15Time =
          d.state.candles15[d.state.candles15.length - 1].time;

        await this.analyze();
      }

      d.state.price = await this.getPrice();
      await this.save();
    } catch (error) {
      d.state.decision = `Erro: ${error.message}`;
      await this.save();
    }

    await this.ctx.storage.setAlarm(Date.now() + 10000);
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
