const BINANCE = "https://api.binance.com/api/v3";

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

      // Compatibilidade com dados gravados por versões anteriores.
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
      const message = error instanceof Error ? error.message : String(error);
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

    // Registra a intenção de iniciar antes das consultas externas.
    d.robotEnabled = true;
    d.lastHeartbeat = Date.now();
    d.state.lastError = null;
    d.state.decision = "Conectando à Binance e carregando candles...";
    await this.save();

    try {
      await this.updateMarket();

      const s = d.state;
      if (s.candles.length < 60 || s.candles15.length < 60 || s.price <= 0) {
        throw new Error(
          `Dados insuficientes da Binance (5m: ${s.candles.length}; 15m: ${s.candles15.length}; preço: ${s.price}).`
        );
      }

      await this.analyze();
