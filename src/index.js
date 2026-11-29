
const OKX = "https://www.okx.com/api/v5";

const POLL_INTERVAL_MS = 60000;
const HEARTBEAT_TIMEOUT_MS = 60000;
const MAX_RETRIES = 2;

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

      if (!Array.isArray(this.data.state.history)) {
        this.data.state.history = [];
      }

      if (!Array.isArray(this.data.state.candles)) {
        this.data.state.candles = [];
      }

      if (!Array.isArray(this.data.state.candles15)) {
        this.data.state.candles15 = [];
      }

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
    await this.getData();
    await this.ctx.storage.put("data", this.data);
  }

  async fetch(request) {
    const url = new URL(request.url);

    try {
      if (
        request.method === "GET" &&
        url.pathname === "/api/state"
      ) {
        return this.json(await this.getStatus());
      }

      if (
        request.method === "POST" &&
        url.pathname === "/api/start"
      ) {
        return await this.start();
      }

      if (
        request.method === "POST" &&
        url.pathname === "/api/stop"
      ) {
        return await this.stop();
      }

      if (
        request.method === "POST" &&
        url.pathname === "/api/heartbeat"
      ) {
        return await this.heartbeat();
      }

      if (
        request.method === "POST" &&
        url.pathname === "/api/reset"
      ) {
        return await this.reset();
      }

      return this.json(
        { error: "Rota não encontrada" },
        404
      );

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
      positionMonitoring:
        d.robotEnabled && !!d.state.position,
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
    d.state.decision =
      "Conectando à OKX e carregando candles...";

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

      await this.ctx.storage.setAlarm(
        Date.now() + POLL_INTERVAL_MS
      );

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
      d.state.decision =
        `Não foi possível iniciar: ${message}`;

      await this.save();
      await this.ctx.storage.deleteAlarm();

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
    await this.ctx.storage.deleteAlarm();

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

    if (d.state.position) {
      return this.json({
        success: false,
        error:
          "Feche a posição simulada antes de reiniciar."
      }, 409);
    }

    d.robotEnabled = false;
    d.state.balance = d.state.initialBalance;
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

    await this.ctx.storage.deleteAlarm();
    await this.save();

    return this.json({
      success: true,
      state: await this.getStatus()
    });
  }

  async requestOKX(url, description) {
    let lastError = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      let response;

      try {
        response = await fetch(url, {
          headers: {
            "Accept": "application/json"
          },
          signal: AbortSignal.timeout(12000)
        });
      } catch (error) {
        lastError = error instanceof Error
          ? error.message
          : String(error);

        if (attempt === MAX_RETRIES) {
          throw new Error(
            `Falha de conexão com a OKX (${description}): ${lastError}`
          );
        }

        await new Promise(resolve =>
          setTimeout(resolve, 1500 * (attempt + 1))
        );

        continue;
      }

      const retryable =
        response.status === 429 ||
        response.status >= 500;

      if (!response.ok && !retryable) {
        throw new Error(
          `OKX retornou erro HTTP ${response.status} (${description}).`
        );
      }

      if (retryable) {
        lastError = `HTTP ${response.status}`;

        if (attempt === MAX_RETRIES) {
          throw new Error(
            `OKX continua limitando ou indisponível (${description}): ${lastError}.`
          );
        }

        const retryAfter = Number(
          response.headers.get("Retry-After")
        );

        const delay =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 10000)
            : 2000 * (attempt + 1);

        await new Promise(resolve =>
          setTimeout(resolve, delay)
        );

        continue;
      }

      const payload = await response.json();

      if (payload.code === "50011") {
        lastError =
          payload.msg || "Limite de requisições atingido";

        if (attempt === MAX_RETRIES) {
          throw new Error(
            `Limite de requisições da OKX atingido (${description}).`
          );
        }

        await new Promise(resolve =>
          setTimeout(resolve, 2000 * (attempt + 1))
        );

        continue;
      }

      if (payload.code !== "0") {
        throw new Error(
          `Erro da OKX (${description}): ${payload.msg || payload.code}.`
        );
      }

      return payload;
    }

    throw new Error(
      `Não foi possível consultar a OKX (${description}).`
    );
  }

  async loadCandles(interval, limit = 200) {
    const url = new URL(`${OKX}/market/candles`);

    url.searchParams.set("instId", "BTC-USDT");
    url.searchParams.set("bar", interval);
    url.searchParams.set("limit", String(limit));

    const payload = await this.requestOKX(
      url.toString(),
      `candles de ${interval}`
    );

    if (!Array.isArray(payload.data)) {
      throw new Error(
        `A OKX não retornou candles válidos de ${interval}.`
      );
    }

    return payload.data
      .filter(row =>
        Array.isArray(row) && row[8] === "1"
      )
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
    const url =
      `${OKX}/market/ticker?instId=BTC-USDT`;

    const data = await this.requestOKX(
      url,
      "preço do Bitcoin"
    );

    if (
      !data.data ||
      !data.data[0] ||
      !data.data[0].last
    ) {
      throw new Error(
        "A OKX não retornou um preço válido para o BTC."
      );
    }

    const price = Number(data.data[0].last);

    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(
        "Preço recebido da OKX é inválido."
      );
    }

    return price;
  }

  async updateMarket() {
    await this.getData();

    const candles5m =
      await this.loadCandles("5m", 200);

    const candles15m =
      await this.loadCandles("15m", 200);

    const price = await this.getPrice();

    if (
      candles5m.length < 60 ||
      candles15m.length < 60
    ) {
      throw new Error(
        "A OKX retornou poucas velas para a análise."
      );
    }

    this.data.state.candles = candles5m;
    this.data.state.candles15 = candles15m;
    this.data.state.price = price;

    this.data.state.lastCandleTime =
      candles5m[candles5m.length - 1].time;

    this.data.state.lastCandle15Time =
      candles15m[candles15m.length - 1].time;

    this.data.state.lastUpdatedAt = Date.now();
    this.data.state.lastError = null;

    await this.save();
  }

  ema(values, period) {
    if (
      !Array.isArray(values) ||
      values.length < period
    ) {
      return null;
    }

    const multiplier = 2 / (period + 1);

    let result = values
      .slice(0, period)
      .reduce((sum, value) => sum + value, 0) /
      period;

    for (let i = period; i < values.length; i++) {
      result =
        (values[i] - result) * multiplier + result;
    }

    return result;
  }

  rsi(values, period = 14) {
    if (
      !Array.isArray(values) ||
      values.length <= period
    ) {
      return null;
    }

    let gains = 0;
    let losses = 0;

    for (let i = 1; i <= period; i++) {
      const change = values[i] - values[i - 1];

      if (change > 0) {
        gains += change;
      } else {
        losses += Math.abs(change);
      }
    }

    let averageGain = gains / period;
    let averageLoss = losses / period;

    for (
      let i = period + 1;
      i < values.length;
      i++
    ) {
      const change = values[i] - values[i - 1];
      const gain = Math.max(change, 0);
      const loss = Math.max(-change, 0);

      averageGain =
        (averageGain * (period - 1) + gain) /
        period;

      averageLoss =
        (averageLoss * (period - 1) + loss) /
        period;
    }

    if (averageLoss === 0) {
      return averageGain === 0 ? 50 : 100;
    }

    const relativeStrength =
      averageGain / averageLoss;

    return 100 - 100 / (1 + relativeStrength);
  }

  analyzeIndicators(candles) {
    if (
      !Array.isArray(candles) ||
      candles.length < 60
    ) {
      throw new Error(
        "Não há velas suficientes para calcular os indicadores."
      );
    }

    const closes =
      candles.map(candle => candle.close);

    const volumes =
      candles.map(candle => candle.volume);

    const ema9 = this.ema(closes, 9);
    const ema21 = this.ema(closes, 21);
    const ema20 = this.ema(closes, 20);
    const ema50 = this.ema(closes, 50);
    const rsi14 = this.rsi(closes, 14);

    const current =
      candles[candles.length - 1];

    const previous =
      candles[candles.length - 2];

    const previousVolumes =
      volumes.slice(-21, -1);

    const averageVolume =
      previousVolumes.reduce(
        (sum, value) => sum + value,
        0
      ) /
      Math.max(previousVolumes.length, 1);

    const volumeRatio =
      averageVolume > 0
        ? current.volume / averageVolume
        : 0;

    const breakout =
      current.close > previous.high;

    return {
      price: current.close,
      ema9,
      ema21,
      ema20,
      ema50,
      rsi: rsi14,
      volumeRatio,
      breakout,
      bullish:
        ema20 !== null &&
        ema50 !== null &&
        current.close > ema20 &&
        ema20 > ema50
    };
  }

  async analyze() {
    await this.getData();

    const candles5m = this.data.state.candles;
    const candles15m = this.data.state.candles15;

    const indicators5m =
      this.analyzeIndicators(candles5m);

    const indicators15m =
      this.analyzeIndicators(candles15m);

    const checks = [
      indicators5m.bullish,
      indicators15m.bullish,
      indicators5m.rsi >= 50 &&
        indicators5m.rsi <= 65,
      indicators5m.ema9 > indicators5m.ema21,
      indicators5m.volumeRatio >=
        this.data.settings.minVolumeRatio,
      indicators5m.breakout
    ];

    const score = checks.filter(Boolean).length;
    const signal = score === 6 ? "COMPRA" : "AGUARDAR";

    // Guarda a quantidade de critérios: 0 a 6.
    this.data.state.score = score;

    this.data.state.lastSignal = signal;

    this.data.state.decision =
      `${score}/6 critérios atendidos. ` +
      (signal === "COMPRA"
        ? "Sinal de compra identificado."
        : "Aguardando uma oportunidade mais favorável.");

    if (
      this.data.robotEnabled &&
      signal === "COMPRA" &&
      !this.data.state.position
    ) {
      await this.openPosition(this.data.state.price);
    }

    await this.save();
  }

  async openPosition(price) {
    await this.getData();

    if (
      !this.data.robotEnabled ||
      this.data.state.position
    ) {
      return;
    }

    const balance = this.data.state.balance;

    const investment =
      balance * this.data.settings.positionFraction;

    const fee =
      investment * this.data.settings.feePct;

    const quantity = investment / price;

    if (
      !Number.isFinite(price) ||
      price <= 0 ||
      investment <= 0 ||
      investment + fee > balance
    ) {
      throw new Error(
        "Não foi possível abrir a posição simulada: valores inválidos."
      );
    }

    this.data.state.balance -= investment + fee;

    this.data.state.position = {
      entryPrice: price,
      quantity,
      investment,
      entryFee: fee,
      stop:
        price * (1 - this.data.settings.stopPct),
      target:
        price * (1 + this.data.settings.targetPct),
      openedAt: Date.now()
    };

    this.data.state.decision =
      "Posição de compra simulada aberta. Monitorando stop e alvo.";

    await this.save();
  }

  async monitorPosition(price) {
    await this.getData();

    const position = this.data.state.position;

    if (
      !this.data.robotEnabled ||
      !position
    ) {
      return;
    }

    if (price <= position.stop) {
      await this.closePosition(price, "STOP LOSS");
      return;
    }

    if (price >= position.target) {
      await this.closePosition(price, "ALVO ATINGIDO");
    }
  }

  async closePosition(price, reason) {
    await this.getData();

    const position = this.data.state.position;

    if (
      !position ||
      !Number.isFinite(price) ||
      price <= 0
    ) {
      return;
    }

    const gross = position.quantity * price;

    const exitFee =
      gross * this.data.settings.feePct;

    const result =
      gross -
      exitFee -
      position.investment -
      position.entryFee;

    this.data.state.balance += gross - exitFee;

    this.data.state.history.unshift({
      entryPrice: position.entryPrice,
      exitPrice: price,
      quantity: position.quantity,
      investment: position.investment,
      entryFee: position.entryFee,
      exitFee,
      result,
      reason,
      openedAt: position.openedAt,
      closedAt: Date.now()
    });

    this.data.state.history =
      this.data.state.history.slice(0, 50);

    this.data.state.position = null;

    this.data.state.decision =
      `${reason}. Resultado simulado: ${result >= 0 ? "+" : ""}${result.toFixed(2)} USDT.`;

    await this.save();
  }

  async alarm() {
    // Carrega os dados antes de acessar robotEnabled.
    await this.getData();

    if (!this.data.robotEnabled) {
      return;
    }

    const heartbeatAge =
      Date.now() - this.data.lastHeartbeat;

    if (heartbeatAge > HEARTBEAT_TIMEOUT_MS) {
      this.data.robotEnabled = false;

      this.data.state.decision =
        "Robô pausado: conexão com a página interrompida.";

      await this.save();
      await this.ctx.storage.deleteAlarm();

      return;
    }

    try {
      // Consultas sequenciais para reduzir requisições.
      const latest5m =
        await this.loadCandles("5m", 5);

      const latest15m =
        await this.loadCandles("15m", 5);

      const price = await this.getPrice();

      await this.monitorPosition(price);

      this.data.state.price = price;

      const candle5m =
        latest5m[latest5m.length - 1];

      const candle15m =
        latest15m[latest15m.length - 1];

      let shouldAnalyze = false;

      if (
        candle5m &&
        candle5m.time > this.data.state.lastCandleTime
      ) {
        const candles =
          await this.loadCandles("5m", 200);

        if (candles.length >= 60) {
          this.data.state.candles = candles;

          this.data.state.lastCandleTime =
            candles[candles.length - 1].time;

          shouldAnalyze = true;
        }
      }

      if (
        candle15m &&
        candle15m.time > this.data.state.lastCandle15Time
      ) {
        const candles =
          await this.loadCandles("15m", 200);

        if (candles.length >= 60) {
          this.data.state.candles15 = candles;

          this.data.state.lastCandle15Time =
            candles[candles.length - 1].time;

          shouldAnalyze = true;
        }
      }

      if (shouldAnalyze) {
        await this.analyze();
      }

      this.data.state.lastUpdatedAt = Date.now();
      this.data.state.lastError = null;

      await this.save();

    } catch (error) {
      this.data.state.lastError =
        error?.message ||
        "Erro desconhecido ao atualizar o mercado.";

      this.data.state.decision =
        `Erro ao atualizar mercado: ${this.data.state.lastError}`;

      await this.save();
    }

    // Agenda a próxima execução somente se continuar ligado.
    if (this.data.robotEnabled) {
      await this.ctx.storage.setAlarm(
        Date.now() + POLL_INTERVAL_MS
      );
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const id =
        env.TRADE_STATE.idFromName("trade-main");

      const stub = env.TRADE_STATE.get(id);

      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  }
};
