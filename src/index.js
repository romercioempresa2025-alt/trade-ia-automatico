
const BINANCE = "https://api.binance.com/api/v3";

const CONFIG = {
  startingBalance: 1000,
  positionFraction: 0.10,
  stopPct: 0.01,
  targetPct: 0.015,
  feePct: 0.001,
  minVolumeRatio: 1.2
};

const HEARTBEAT_TIMEOUT = 30000;
const POLL_INTERVAL = 10000;

function freshData() {
  return {
    state: {
      balance: CONFIG.startingBalance,
      initialBalance: CONFIG.startingBalance,
      position: null,
      trades: [],
      updatedAt: new Date().toISOString()
    },
    robotEnabled: false,
    lastHeartbeat: 0,
    price: null,
    priceUpdatedAt: 0,
    candles5: [],
    candles15: [],
    lastCandle5: 0,
    lastCandle15: 0,
    signal: {
      decision: "CARREGANDO",
      score: 0,
      reasons: []
    }
  };
}

function ema(values, period) {
  if (values.length < period) return null;

  const k = 2 / (period + 1);

  let value = values.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    value = values[i] * k + value * (1 - k);
  }

  return value;
}

function emaSeries(values, period) {
  const result = Array(values.length).fill(null);

  if (values.length < period) return result;

  const k = 2 / (period + 1);

  let value = values.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  result[period - 1] = value;

  for (let i = period; i < values.length; i++) {
    value = values[i] * k + value * (1 - k);
    result[i] = value;
  }

  return result;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;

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

  if (losses === 0) return 100;

  const rs = (gains / period) / (losses / period);

  return 100 - 100 / (1 + rs);
}

function macdHistogram(values) {
  const fast = emaSeries(values, 12);
  const slow = emaSeries(values, 26);

  const line = fast.map((value, index) => {
    if (value === null || slow[index] === null) {
      return null;
    }

    return value - slow[index];
  }).filter(value => value !== null);

  if (line.length < 9) return null;

  const signal = ema(line, 9);

  return signal === null
    ? null
    : line[line.length - 1] - signal;
}

function analyze(d) {
  const c5 = d.candles5;
  const c15 = d.candles15;

  if (c5.length < 60 || c15.length < 60) {
    d.signal = {
      decision: "AGUARDAR",
      score: 0,
      reasons: [
        "Aguardando histórico suficiente de candles."
      ]
    };

    return;
  }

  const closes5 = c5.map(c => c.close);
  const closes15 = c15.map(c => c.close);

  const e9 = ema(closes5, 9);
  const e21 = ema(closes5, 21);
  const e20 = ema(closes15, 20);
  const e50 = ema(closes15, 50);
  const rv = rsi(closes5);
  const macd = macdHistogram(closes5);

  if ([e9, e21, e20, e50, rv, macd].some(v => v === null)) {
    d.signal = {
      decision: "AGUARDAR",
      score: 0,
      reasons: [
        "Indicadores ainda não disponíveis para análise."
      ]
    };

    return;
  }

  const volumes = c5.slice(-21, -1).map(c => c.volume);

  const averageVolume =
    volumes.reduce((a, b) => a + b, 0) /
    (volumes.length || 1);

  const last = c5[c5.length - 1];
  const previous = c5[c5.length - 2];

  const trend = e20 > e50;
  const emaBull = e9 > e21;
  const rsiOk = rv >= 50 && rv <= 65;
  const macdOk = macd > 0;

  const volumeRatio = averageVolume
    ? last.volume / averageVolume
    : 0;

  const volumeOk = volumeRatio >= CONFIG.minVolumeRatio;
  const breakout = last.close > previous.high;

  const checks = [
    trend,
    emaBull,
    rsiOk,
    macdOk,
    volumeOk,
    breakout
  ];

  d.signal = {
    decision: checks.every(Boolean)
      ? "COMPRA SIMULADA"
      : "AGUARDAR",

    score: Math.round(
      checks.filter(Boolean).length / checks.length * 100
    ),

    reasons: [
      `Tendência 15m: ${trend ? "favorável" : "não favorável"}`,
      `EMA9 acima da EMA21: ${emaBull ? "sim" : "não"}`,
      `RSI ${rv.toFixed(1)}: ${rsiOk ? "dentro da faixa 50–65" : "fora da faixa 50–65"}`,
      `MACD: ${macdOk ? "positivo" : "não positivo"}`,
      `Volume relativo ${volumeRatio.toFixed(2)}x: ${volumeOk ? "suficiente" : "baixo"}`,
      `Rompimento da máxima anterior: ${breakout ? "confirmado" : "não confirmado"}`
    ],

    indicators: {
      rsi: +rv.toFixed(2),
      ema9: +e9.toFixed(2),
      ema21: +e21.toFixed(2),
      macd: +macd.toFixed(4),
      volumeRatio: +volumeRatio.toFixed(2),
      trend: trend ? "Alta" : "Baixa"
    },

    candleTime: last.closeTime
  };
}

function closePosition(d, price, reason) {
  const p = d.state.position;

  if (!p) return;

  const exitValue = p.quantity * price;
  const exitFee = exitValue * CONFIG.feePct;
  const gross = (price - p.entryPrice) * p.quantity;
  const net = gross - p.entryFee - exitFee;

  d.state.balance += exitValue - exitFee;

  d.state.trades.unshift({
    openedAt: p.openedAt,
    closedAt: new Date().toISOString(),
    entryPrice: p.entryPrice,
    exitPrice: price,
    quantity: p.quantity,
    result: net,
    reason,
    won: net > 0
  });

  d.state.position = null;
}

function openPosition(d, price, time) {
  if (
    d.state.position ||
    d.state.balance <= 0 ||
    !d.robotEnabled
  ) {
    return;
  }

  const allocation =
    d.state.balance * CONFIG.positionFraction;

  const entryFee = allocation * CONFIG.feePct;
  const quantity = (allocation - entryFee) / price;
  const totalCost = quantity * price + entryFee;

  if (totalCost > d.state.balance) return;

  d.state.balance -= totalCost;

  d.state.position = {
    openedAt: time || new Date().toISOString(),
    entryPrice: price,
    quantity,
    entryFee,
    stopPrice: price * (1 - CONFIG.stopPct),
    targetPrice: price * (1 + CONFIG.targetPct)
  };
}

function monitorPosition(d, price) {
  const p = d.state.position;

  if (!p || !Number.isFinite(price)) return;

  if (price <= p.stopPrice) {
    closePosition(d, p.stopPrice, "STOP");
  } else if (price >= p.targetPrice) {
    closePosition(d, p.targetPrice, "ALVO");
  }
}

function parseKline(row) {
  return {
    openTime: row[0],
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
    closeTime: row[6]
  };
}

async function loadCandles(interval, limit = 200) {
  const url =
    `${BINANCE}/klines?symbol=BTCUSDT&interval=${interval}&limit=${limit}`;

  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Binance HTTP ${response.status}`);
  }

  const rows = await response.json();

  // Remove o candle que ainda está em formação.
  return rows.slice(0, -1).map(parseKline);
}

async function getPrice() {
  const response = await fetch(
    `${BINANCE}/ticker/price?symbol=BTCUSDT`
  );

  if (!response.ok) {
    throw new Error("Preço indisponível na Binance.");
  }

  const data = await response.json();

  return Number(data.price);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

export class TradeState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async readData() {
    return await this.ctx.storage.get("data") || freshData();
  }

  async saveData(d) {
    d.state.updatedAt = new Date().toISOString();

    await this.ctx.storage.put("data", d);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    let d = await this.readData();

    if (method === "GET" && path === "/api/state") {
      const connected =
        Date.now() - d.priceUpdatedAt < 45000;

      return json({
        connected,
        price: d.price,
        signal: d.signal,
        config: CONFIG,
        state: d.state,
        robotEnabled: d.robotEnabled,
        positionMonitoring:
          d.robotEnabled && !!d.state.position,
        heartbeatTimeoutSeconds: HEARTBEAT_TIMEOUT / 1000
      });
    }

    if (method === "POST" && path === "/api/start") {
      try {
        d.candles5 = await loadCandles("5m");
        d.candles15 = await loadCandles("15m");

        d.price = await getPrice();
        d.priceUpdatedAt = Date.now();

        d.lastCandle5 =
          d.candles5.at(-1)?.closeTime || 0;

        d.lastCandle15 =
          d.candles15.at(-1)?.closeTime || 0;

        analyze(d);

        d.robotEnabled = true;
        d.lastHeartbeat = Date.now();

        await this.saveData(d);

        await this.ctx.storage.setAlarm(
          Date.now() + POLL_INTERVAL
        );

        return json({
          ok: true,
          robotEnabled: true,
          message: "Robô ligado. Simulação automática iniciada."
        });

      } catch (error) {
        return json({
          ok: false,
          error:
            "Não foi possível conectar à Binance: " +
            error.message
        }, 503);
      }
    }

    if (method === "POST" && path === "/api/stop") {
      d.robotEnabled = false;
      d.lastHeartbeat = 0;

      await this.saveData(d);
      await this.ctx.storage.deleteAlarm();

      return json({
        ok: true,
        robotEnabled: false,
        positionMonitoring: false,

        message: d.state.position
          ? "Robô desligado. A posição ficou congelada na simulação."
          : "Robô desligado. Nenhuma posição aberta."
      });
    }

    if (method === "POST" && path === "/api/heartbeat") {
      if (d.robotEnabled) {
        d.lastHeartbeat = Date.now();

        await this.saveData(d);
      }

      return json({
        ok: true,
        robotEnabled: d.robotEnabled
      });
    }

    if (method === "POST" && path === "/api/reset") {
      if (d.state.position) {
        return json({
          ok: false,
          error:
            "Existe uma posição aberta. Aguarde antes de reiniciar."
        }, 409);
      }

      await this.ctx.storage.deleteAlarm();

      d = freshData();

      await this.saveData(d);

      return json({
        ok: true,
        state: d.state
      });
    }

    return json({
      error: "Endpoint não encontrado"
    }, 404);
  }

  async alarm() {
    let d = await this.readData();

    if (!d.robotEnabled) return;

    if (
      Date.now() - d.lastHeartbeat >
      HEARTBEAT_TIMEOUT
    ) {
      d.robotEnabled = false;
      d.lastHeartbeat = 0;

      await this.saveData(d);

      return;
    }

    try {
      // Atualiza o preço atual do Bitcoin.
      d.price = await getPrice();
      d.priceUpdatedAt = Date.now();

      // Monitora a posição somente enquanto o robô está ligado.
      monitorPosition(d, d.price);

      // Busca os candles fechados mais recentes de 5 minutos.
      const recent5 = await loadCandles("5m", 5);
      const latest5 = recent5.at(-1);

      if (
        latest5 &&
        latest5.closeTime > d.lastCandle5
      ) {
        // Recupera o histórico recente completo.
        // Isso evita perder candles intermediários.
        d.candles5 = await loadCandles("5m", 200);

        d.lastCandle5 =
          d.candles5.at(-1)?.closeTime || 0;

        // Verifica se surgiu um novo candle de 15 minutos.
        const recent15 = await loadCandles("15m", 5);
        const latest15 = recent15.at(-1);

        if (
          latest15 &&
          latest15.closeTime > d.lastCandle15
        ) {
          d.candles15 = await loadCandles("15m", 200);

          d.lastCandle15 =
            d.candles15.at(-1)?.closeTime || 0;
        }

        // Analisa os indicadores com os candles atualizados.
        analyze(d);

        const closed5 = d.candles5.at(-1);

        // Abre posição simulada somente se todos os critérios
        // da estratégia forem atendidos.
        if (
          !d.state.position &&
          d.robotEnabled &&
          d.signal.decision === "COMPRA SIMULADA" &&
          closed5
        ) {
          openPosition(
            d,
            closed5.close,
            new Date(closed5.closeTime).toISOString()
          );
        }
      }

      await this.saveData(d);

    } catch (error) {
      console.error(
        "Erro na atualização:",
        error.message
      );
    }

    // Agenda a próxima verificação enquanto estiver ligado.
    if (d.robotEnabled) {
      await this.ctx.storage.setAlarm(
        Date.now() + POLL_INTERVAL
      );
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const id = env.TRADE_STATE.idFromName(
        "trade-ia-principal"
      );

      const object = env.TRADE_STATE.get(id);

      return object.fetch(request);
    }

    return env.ASSETS.fetch(request);
  }
};
