
const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, "trade-data.json");

const BINANCE_REST = "https://api.binance.com/api/v3/klines";
const BINANCE_WS = "wss://stream.binance.com:9443/ws/btcusdt@kline_5m";

// SIMULADOR: não envia ordens reais à Binance.
const CONFIG = {
  startingBalance: 1000,
  positionFraction: 0.10,
  stopPct: 0.01,
  targetPct: 0.015,
  feePct: 0.001,
  minVolumeRatio: 1.2,
};

const HEARTBEAT_TIMEOUT_MS = 30000;

let state = loadState();
let candles5 = [];
let candles15 = [];
let latestPrice = null;

let lastSignal = {
  decision: "CARREGANDO",
  score: 0,
  reasons: [],
};

let socket = null;
let reconnectTimer = null;

let tradingEnabled = false;
let lastHeartbeat = 0;

function freshState() {
  return {
    balance: CONFIG.startingBalance,
    initialBalance: CONFIG.startingBalance,
    position: null,
    trades: [],
    updatedAt: new Date().toISOString(),
  };
}

function loadState() {
  try {
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));

    if (
      saved &&
      typeof saved.balance === "number" &&
      Array.isArray(saved.trades)
    ) {
      return saved;
    }
  } catch (error) {
    console.log("Criando nova conta simulada.");
  }

  return freshState();
}

function saveState() {
  state.updatedAt = new Date().toISOString();

  const tempFile = DATA_FILE + ".tmp";

  fs.writeFileSync(tempFile, JSON.stringify(state, null, 2));
  fs.renameSync(tempFile, DATA_FILE);
}

function updateControlTimeout() {
  if (
    tradingEnabled &&
    Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT_MS
  ) {
    tradingEnabled = false;
    lastHeartbeat = 0;

    console.log(
      "Robô desligado por falta de confirmação do aplicativo."
    );
  }
}

// Verifica o heartbeat continuamente, sem depender de novos candles.
const heartbeatTimer = setInterval(updateControlTimeout, 1000);

if (heartbeatTimer.unref) {
  heartbeatTimer.unref();
}

function ema(values, period) {
  if (values.length < period) return null;

  const k = 2 / (period + 1);

  let value =
    values.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    value = values[i] * k + value * (1 - k);
  }

  return value;
}

function emaSeries(values, period) {
  const output = Array(values.length).fill(null);

  if (values.length < period) return output;

  const k = 2 / (period + 1);

  let value =
    values.slice(0, period).reduce((a, b) => a + b, 0) / period;

  output[period - 1] = value;

  for (let i = period; i < values.length; i++) {
    value = values[i] * k + value * (1 - k);
    output[i] = value;
  }

  return output;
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

  const averageGain = gains / period;
  const averageLoss = losses / period;
  const rs = averageGain / averageLoss;

  return 100 - 100 / (1 + rs);
}

function macdHistogram(values) {
  const fast = emaSeries(values, 12);
  const slow = emaSeries(values, 26);

  const line = fast
    .map((value, index) =>
      value === null || slow[index] === null
        ? null
        : value - slow[index]
    )
    .filter((value) => value !== null);

  if (line.length < 9) return null;

  const signal = ema(line, 9);

  if (signal === null) return null;

  return line[line.length - 1] - signal;
}

function analyze() {
  if (candles5.length < 60 || candles15.length < 60) {
    return lastSignal;
  }

  const closes5 = candles5.map((c) => c.close);
  const closes15 = candles15.map((c) => c.close);

  const ema9 = ema(closes5, 9);
  const ema21 = ema(closes5, 21);
  const ema20_15 = ema(closes15, 20);
  const ema50_15 = ema(closes15, 50);

  const rsiValue = rsi(closes5, 14);
  const macdValue = macdHistogram(closes5);

  if (
    [ema9, ema21, ema20_15, ema50_15, rsiValue, macdValue].some(
      (value) => value === null
    )
  ) {
    return lastSignal;
  }

  const volumes = candles5
    .slice(-21, -1)
    .map((c) => c.volume);

  const averageVolume =
    volumes.reduce((a, b) => a + b, 0) /
    (volumes.length || 1);

  const last = candles5[candles5.length - 1];
  const previous = candles5[candles5.length - 2];

  const volumeRatio = averageVolume
    ? last.volume / averageVolume
    : 0;

  const trend = ema20_15 > ema50_15;
  const emaBull = ema9 > ema21;
  const rsiOk = rsiValue >= 50 && rsiValue <= 65;
  const macdOk = macdValue > 0;
  const volumeOk = volumeRatio >= CONFIG.minVolumeRatio;
  const breakout = last.close > previous.high;

  const checks = [
    trend,
    emaBull,
    rsiOk,
    macdOk,
    volumeOk,
    breakout,
  ];

  const score = Math.round(
    (checks.filter(Boolean).length / checks.length) * 100
  );

  const reasons = [
    `Tendência 15m: ${trend ? "favorável" : "não favorável"}`,
    `EMA9 acima da EMA21: ${emaBull ? "sim" : "não"}`,
    `RSI ${rsiValue.toFixed(1)}: ${
      rsiOk ? "dentro da faixa 50–65" : "fora da faixa 50–65"
    }`,
    `MACD: ${macdOk ? "positivo" : "não positivo"}`,
    `Volume relativo ${volumeRatio.toFixed(2)}x: ${
      volumeOk ? "suficiente" : "baixo"
    }`,
    `Rompimento da máxima anterior: ${
      breakout ? "confirmado" : "não confirmado"
    }`,
  ];

  lastSignal = {
    decision: checks.every(Boolean)
      ? "COMPRA SIMULADA"
      : "AGUARDAR",
    score,
    reasons,
    indicators: {
      rsi: +rsiValue.toFixed(2),
      ema9: +ema9.toFixed(2),
      ema21: +ema21.toFixed(2),
      macd: +macdValue.toFixed(4),
      volumeRatio: +volumeRatio.toFixed(2),
      trend: trend ? "Alta" : "Baixa",
    },
    candleTime: last.closeTime,
  };

  return lastSignal;
}

function closePosition(price, reason, time) {
  const position = state.position;

  if (!position) return;

  const exitValue = position.quantity * price;
  const exitFee = exitValue * CONFIG.feePct;

  const gross =
    (price - position.entryPrice) * position.quantity;

  const net = gross - position.entryFee - exitFee;

  state.balance += exitValue - exitFee;

  state.trades.unshift({
    openedAt: position.openedAt,
    closedAt: time || new Date().toISOString(),
    entryPrice: position.entryPrice,
    exitPrice: price,
    quantity: position.quantity,
    result: net,
    reason,
    won: net > 0,
  });

  state.position = null;

  saveState();

  console.log(
    `Posição simulada encerrada: ${reason} em ${price}`
  );
}

// Verifica máxima e mínima do candle.
// Se stop e alvo forem atingidos no mesmo candle,
// considera o stop primeiro, de forma conservadora.
function monitorOpenPosition(low, high, time) {
  const position = state.position;

  if (
    !position ||
    !Number.isFinite(low) ||
    !Number.isFinite(high)
  ) {
    return;
  }

  if (low <= position.stopPrice) {
    closePosition(
      position.stopPrice,
      "STOP",
      time
    );
  } else if (high >= position.targetPrice) {
    closePosition(
      position.targetPrice,
      "ALVO",
      time
    );
  }
}

function openPosition(price, time) {
  if (
    state.position ||
    state.balance <= 0 ||
    !tradingEnabled
  ) {
    return;
  }

  const allocation =
    state.balance * CONFIG.positionFraction;

  const entryFee = allocation * CONFIG.feePct;

  const quantity = (allocation - entryFee) / price;

  const totalCost = quantity * price + entryFee;

  if (totalCost > state.balance) return;

  state.balance -= totalCost;

  state.position = {
    openedAt: time || new Date().toISOString(),
    entryPrice: price,
    quantity,
    entryFee,
    stopPrice: price * (1 - CONFIG.stopPct),
    targetPrice: price * (1 + CONFIG.targetPct),
  };

  saveState();

  console.log(`Compra simulada aberta em ${price}`);
}

function processClosedCandle(candle) {
  latestPrice = candle.close;

  analyze();
  updateControlTimeout();

  if (
    !state.position &&
    tradingEnabled &&
    lastSignal.decision === "COMPRA SIMULADA"
  ) {
    openPosition(
      candle.close,
      new Date(candle.closeTime).toISOString()
    );
  }
}

function parseKline(kline) {
  return {
    openTime: kline[0],
    open: +kline[1],
    high: +kline[2],
    low: +kline[3],
    close: +kline[4],
    volume: +kline[5],
    closeTime: kline[6],
  };
}

async function loadCandles(interval, limit = 200) {
  const url =
    `${BINANCE_REST}?symbol=BTCUSDT&interval=${interval}&limit=${limit}`;

  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Binance HTTP ${response.status}`);
  }

  const rows = await response.json();

  // Não utiliza o candle que ainda está em formação.
  return rows.slice(0, -1).map(parseKline);
}

async function initialize() {
  try {
    candles5 = await loadCandles("5m");
    candles15 = await loadCandles("15m");

    latestPrice = candles5.at(-1)?.close ?? null;

    analyze();
    connectSocket();

  } catch (error) {
    console.error(
      "Falha ao carregar candles:",
      error.message
    );

    setTimeout(initialize, 10000);
  }
}

function connectSocket() {
  clearTimeout(reconnectTimer);

  try {
    socket = new WebSocket(BINANCE_WS);

    socket.on("open", () => {
      console.log("Binance WebSocket conectado.");
    });

    socket.on("message", async (raw) => {
      try {
        const message = JSON.parse(raw.toString());
        const kline = message.k;

        if (!kline) return;

        latestPrice = +kline.c;

        // Proteção continua ativa mesmo com o robô desligado.
        // Usa máxima e mínima atualizadas do candle de 5 minutos.
        monitorOpenPosition(
          +kline.l,
          +kline.h,
          new Date().toISOString()
        );

        if (kline.x) {
          const candle = parseKline([
            kline.t,
            kline.o,
            kline.h,
            kline.l,
            kline.c,
            kline.v,
            kline.T,
          ]);

          candles5.push(candle);

          if (candles5.length > 250) {
            candles5.shift();
          }

          processClosedCandle(candle);

          // Atualiza candles de 15 minutos no fechamento
          // de cada período de 15 minutos.
          if (
            (kline.T + 1) % (15 * 60 * 1000) <
            5 * 60 * 1000
          ) {
            try {
              candles15 = await loadCandles("15m");
            } catch (error) {
              console.error(
                "Falha ao atualizar candles de 15m:",
                error.message
              );
            }
          }
        }
      } catch (error) {
        console.error(
          "Mensagem inválida do WebSocket:",
          error.message
        );
      }
    });

    socket.on("close", () => {
      console.log(
        "WebSocket desconectado. Tentando reconectar..."
      );

      reconnectTimer = setTimeout(connectSocket, 5000);
    });

    socket.on("error", (error) => {
      console.error("WebSocket:", error.message);
    });

  } catch (error) {
    console.error("Erro ao conectar WebSocket:", error.message);

    reconnectTimer = setTimeout(connectSocket, 5000);
  }
}

function sendJson(response, object, status = 200) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });

  response.end(JSON.stringify(object));
}

const publicDirectory = path.resolve(__dirname, "public");

const server = http.createServer(async (request, response) => {
  let url;

  try {
    url = new URL(request.url, "http://localhost");
  } catch (error) {
    return sendJson(response, { error: "URL inválida" }, 400);
  }

  if (
    request.method === "GET" &&
    url.pathname === "/api/state"
  ) {
    updateControlTimeout();

    return sendJson(response, {
      connected: socket?.readyState === WebSocket.OPEN,
      price: latestPrice,
      signal: lastSignal,
      config: CONFIG,
      state,
      robotEnabled: tradingEnabled,
      positionMonitoring: !!state.position,
      heartbeatTimeoutSeconds:
        HEARTBEAT_TIMEOUT_MS / 1000,
    });
  }

  if (
    request.method === "POST" &&
    url.pathname === "/api/start"
  ) {
    if (socket?.readyState !== WebSocket.OPEN) {
      return sendJson(
        response,
        {
          ok: false,
          error: "Conexão com a Binance indisponível.",
        },
        503
      );
    }

    tradingEnabled = true;
    lastHeartbeat = Date.now();

    return sendJson(response, {
      ok: true,
      robotEnabled: true,
      message:
        "Robô ligado. Novas entradas permitidas enquanto o aplicativo confirmar atividade.",
    });
  }

  if (
    request.method === "POST" &&
    url.pathname === "/api/stop"
  ) {
    tradingEnabled = false;
    lastHeartbeat = 0;

    return sendJson(response, {
      ok: true,
      robotEnabled: false,
      positionMonitoring: !!state.position,
      message: state.position
        ? "Novas entradas bloqueadas. Stop e alvo continuam sendo monitorados pelo servidor."
        : "Robô desligado. Nenhuma posição aberta.",
    });
  }

  if (
    request.method === "POST" &&
    url.pathname === "/api/heartbeat"
  ) {
    updateControlTimeout();

    if (tradingEnabled) {
      lastHeartbeat = Date.now();
    }

    return sendJson(response, {
      ok: true,
      robotEnabled: tradingEnabled,
    });
  }

  if (
    request.method === "POST" &&
    url.pathname === "/api/reset"
  ) {
    if (state.position) {
      return sendJson(
        response,
        {
          ok: false,
          error:
            "Existe uma posição aberta. Encerre-a antes de zerar a conta.",
        },
        409
      );
    }

    tradingEnabled = false;
    lastHeartbeat = 0;

    state = freshState();
    saveState();

    return sendJson(response, {
      ok: true,
      state,
    });
  }

  if (url.pathname.startsWith("/api/")) {
    return sendJson(
      response,
      { error: "Endpoint não encontrado" },
      404
    );
  }

  if (request.method !== "GET") {
    return sendJson(
      response,
      { error: "Método não permitido" },
      405
    );
  }

  let requestedPath;

  try {
    requestedPath = decodeURIComponent(
      url.pathname === "/" ? "/index.html" : url.pathname
    );
  } catch (error) {
    return sendJson(
      response,
      { error: "Caminho inválido" },
      400
    );
  }

  const fullPath = path.resolve(
    publicDirectory,
    "." + requestedPath
  );

  if (
    fullPath !== publicDirectory &&
    !fullPath.startsWith(publicDirectory + path.sep)
  ) {
    return sendJson(
      response,
      { error: "Acesso negado" },
      403
    );
  }

  fs.readFile(fullPath, (error, data) => {
    if (error) {
      response.writeHead(404, {
        "Content-Type": "text/plain; charset=utf-8",
      });

      return response.end("Arquivo não encontrado");
    }

    const extension = path.extname(fullPath);

    const contentType =
      extension === ".html"
        ? "text/html; charset=utf-8"
        : extension === ".css"
        ? "text/css; charset=utf-8"
        : extension === ".js"
        ? "text/javascript; charset=utf-8"
        : "application/octet-stream";

    response.writeHead(200, {
      "Content-Type": contentType,
    });

    response.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`Trade IA em execução na porta ${PORT}`);
  initialize();
});
