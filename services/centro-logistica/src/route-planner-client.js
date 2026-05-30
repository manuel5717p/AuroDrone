const { randomUUID } = require("node:crypto");

const DEFAULT_TIMEOUT_MS = 500;
const DEFAULT_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 50;
const DEFAULT_MAX_BACKOFF_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

// Calcula espera entre reintentos con backoff exponencial y jitter.
// Formula: min(baseMs * 2^(attempt-1), maxMs) + jitter aleatorio hasta 20%
// El jitter evita thundering herd: multiples clientes reintentando al mismo tiempo.
function calculateBackoffMs(attempt, baseMs, maxMs) {
  const cap = maxMs !== undefined ? maxMs : DEFAULT_MAX_BACKOFF_MS;
  const exponential = baseMs * Math.pow(2, attempt - 1);
  const capped = Math.min(exponential, cap);
  const jitter = Math.floor(Math.random() * capped * 0.2);
  return capped + jitter;
}

function getPlannerConfig(overrides) {
  const o = overrides || {};
  return {
    baseUrl: o.baseUrl || process.env.PLANIFICADOR_RUTAS_URL || "http://127.0.0.1:8003",
    timeoutMs: parsePositiveInteger(o.timeoutMs !== undefined ? o.timeoutMs : process.env.ROUTE_PLANNER_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    retries: parsePositiveInteger(o.retries !== undefined ? o.retries : process.env.ROUTE_PLANNER_RETRIES, DEFAULT_RETRIES),
    backoffMs: parsePositiveInteger(o.backoffMs !== undefined ? o.backoffMs : process.env.ROUTE_PLANNER_BACKOFF_MS, DEFAULT_BACKOFF_MS),
    sleepFn: o.sleepFn || sleep
  };
}

function toPlannerPayload(order) {
  return {
    origin: {
      x: order.pickup_location.longitude,
      y: order.pickup_location.latitude
    },
    deliveries: [
      {
        id: order.id,
        location: {
          x: order.destination.longitude,
          y: order.destination.latitude
        }
      }
    ]
  };
}

// Retryable: errores transitorios o de presion (408, 429, 5xx)
// NO retryable: errores de negocio o validacion (400, 422, otros 4xx)
function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function buildPlannerError(message, metadata) {
  const error = new Error(message);
  error.metadata = metadata || {};
  return error;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(function() { controller.abort(); }, timeoutMs);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } finally {
    clearTimeout(timeout);
  }
}

async function planRouteForOrder(order, configOverrides, correlationId) {
  const config = getPlannerConfig(configOverrides);
  const url = config.baseUrl.replace(/\/$/, "") + "/api/v1/routes/plan";
  const maxAttempts = config.retries + 1;
  const errors = [];

  const xCorrelationId = correlationId || randomUUID();
  const idempotencyKey = "route-plan-order-" + order.id;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-correlation-id": xCorrelationId,
            "idempotency-key": idempotencyKey
          },
          body: JSON.stringify(toPlannerPayload(order))
        },
        config.timeoutMs
      );

      if (response.ok) {
        return {
          plan: await response.json(),
          attempts: attempt,
          correlationId: xCorrelationId
        };
      }

      const detail = await response.text();
      errors.push({ attempt: attempt, status: response.status, detail: detail });

      if (!isRetryableStatus(response.status)) {
        throw buildPlannerError("planificador-rutas rechazo la solicitud", {
          attempts: attempt,
          errors: errors,
          retryable: false,
          status: response.status,
          detail: detail
        });
      }
    } catch (error) {
      if (error.metadata) {
        throw error;
      }
      errors.push({ attempt: attempt, name: error.name, message: error.message });
      if (attempt === maxAttempts) {
        throw buildPlannerError("no se pudo obtener ruta desde planificador-rutas", {
          attempts: attempt,
          errors: errors,
          retryable: true
        });
      }
    }

    if (attempt < maxAttempts) {
      await config.sleepFn(calculateBackoffMs(attempt, config.backoffMs));
    }
  }

  throw buildPlannerError("no se pudo obtener ruta desde planificador-rutas", {
    attempts: maxAttempts,
    errors: errors,
    retryable: true
  });
}

module.exports = {
  getPlannerConfig,
  planRouteForOrder,
  toPlannerPayload,
  calculateBackoffMs,
  isRetryableStatus
};
