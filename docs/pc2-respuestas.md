# PC2 - AURA bajo presion

## Datos del estudiante
- Nombre: Miguel Arias
- Codigo:U22223307
- Seccion:Sistemas Distribuidos

---

## Fase 0 - Preparacion

### Comandos ejecutados

```bash
cd services/centro-logistica && npm install && npm test
cd ../planificador-rutas && npm install && npm test
```

### Servicios revisados

- `services/gestor-flota` - puerto 8001, REST `/api/v1/drones`
- `services/centro-logistica` - puerto 8002, REST `/api/v1/orders`
- `services/planificador-rutas` - puerto 8003, REST `/api/v1/routes/plan`
- `services/monitor-telemetria` - puerto 50051, gRPC TelemetryService

### Resultado inicial

```
centro-logistica:    29 tests, 29 pass, 0 fail
planificador-rutas:   4 tests,  4 pass, 0 fail
```

Todos los tests del estado inicial pasaron correctamente.

### Problemas encontrados

El cliente `route-planner-client.js` usaba backoff lineal simple en lugar de exponencial con jitter. Tampoco propagaba headers de trazabilidad (`X-Correlation-Id`) ni enviaba `Idempotency-Key` al planificador. Esas mejoras se aplican en Fase 1.

---

## Fase 1 - Resiliencia

### Archivo(s) modificado(s)
- `services/centro-logistica/src/route-planner-client.js`
- `services/centro-logistica/src/routes.js`

### Politica aplicada
- **Timeout:** 500ms por defecto (configurable via `ROUTE_PLANNER_TIMEOUT_MS`). Se aborta la conexion con `AbortController`.
- **Reintentos maximos:** 2 reintentos + 1 intento inicial = 3 intentos en total. No hay retries infinitos.
- **Backoff:** Exponencial. Formula: `min(baseMs * 2^(attempt-1), 5000ms)`.
  - Intento 1 falla: espera ~50ms
  - Intento 2 falla: espera ~100ms
  - Techo en 5000ms para evitar esperas irrazonables.
- **Jitter:** Aleatorio hasta 20% del valor calculado. Evita que multiples instancias reintenten al mismo tiempo (thundering herd).
- **Errores retryable:** 408, 429, 5xx (errores transitorios o de presion que pueden resolverse solos).
- **Errores no retryable:** 400, 422, otros 4xx (errores de negocio o validacion — repetir produce el mismo resultado).

### Trazabilidad
- En `routes.js` se lee el header `X-Correlation-Id` del request entrante. Si el cliente lo envio se reutiliza; si no, se genera un `randomUUID()`.
- Se devuelve al cliente via `res.setHeader` y se pasa a `planRouteForOrder()` como tercer argumento.
- En `route-planner-client.js` ese valor se envia como header `x-correlation-id` en cada llamada HTTP al planificador, incluyendo los reintentos.

### Idempotencia
- La `Idempotency-Key` enviada al planificador se construye como `"route-plan-order-" + order.id`.
- Representa la intencion de negocio ("planificar ruta para la orden X"), no el intento tecnico.
- Los 3 intentos de un mismo retry llevan la misma clave, evitando que el planificador cree dos misiones para la misma orden.

### Justificacion tecnica
- **Por que no todo error debe reintentarse?** Un 422 indica zona fuera de cobertura u otro error de negocio. Reintentar el mismo payload produce el mismo 422 y consume recursos sin posibilidad de exito. Solo se reintentan errores donde el servicio puede recuperarse solo.
- **Por que retry sin idempotencia es peligroso?** Si el planificador proceso la solicitud pero la respuesta llego tarde (timeout en el cliente), reintentar sin idempotency-key crearia una segunda mision para la misma orden.
- **Que pasa si un timeout ocurre pero el servicio remoto si proceso la solicitud?** Con idempotencia, el retry es seguro porque el planificador retorna el resultado ya calculado sin procesar dos veces.

---

## Fase 2 - Semanticas de entrega

### Archivo(s) revisado(s) o modificado(s)
- `services/centro-logistica/src/delivery-events-consumer.js` 
- `services/centro-logistica/src/delivery-events-lab.js` 

### Comando ejecutado
```bash
cd services/centro-logistica

node src/delivery-events-lab.js lost-message
node src/delivery-events-lab.js duplicate-event
node src/delivery-events-lab.js same-mission-different-event
node src/delivery-events-lab.js wrong-mission
```

### Escenarios validados

| Escenario | Resultado observado |
|---|---|
| Evento nuevo | `processed / applied: true` — orden pasa a `entregada`, drone a `disponible`, appliedEffects: 1 |
| Evento duplicado mismo eventId | `ignored / duplicate_event_id` — segundo evento ignorado, appliedEffects sigue en 1, sin efecto duplicado |
| Evento distinto misma mision | `ignored / order_already_delivered` — eventId diferente pero orden ya entregada, segundo evento bloqueado por estado de negocio |
| missionId incorrecta | `rejected / evento inconsistente con la mision` — orden y drone no cambian, appliedEffects: 0 |

### Justificacion tecnica

**Que semantica de entrega aplica a EntregaCompletada?**
At-least-once con idempotencia. El evento puede llegar mas de una vez (duplicados de red, reintentos del productor), pero el efecto de negocio debe aplicarse exactamente una vez. No es at-most-once porque perder el evento deja la orden y el drone en estado incorrecto indefinidamente.

**Por que un consumidor de eventos criticos debe ser idempotente?**
Porque en sistemas distribuidos no se puede garantizar entrega exactamente una vez a nivel de transporte. El broker o el productor pueden reintentar. Si el consumidor no es idempotente, cada reintento duplica el efecto: libera el drone dos veces, marca la orden como entregada dos veces, corrompe el estado.

**Cual es la diferencia entre mensaje duplicado y efecto duplicado?**
Un mensaje duplicado es recibir dos veces el mismo evento (mismo eventId). El efecto duplicado es ejecutar dos veces la accion de negocio (actualizar orden + liberar drone). El consumidor puede recibir mensajes duplicados sin problema siempre que detecte el duplicado y no aplique el efecto dos veces. Son conceptos separados.

**Que significa effectively-once en este caso?**
Significa que aunque el mensaje llegue N veces, el efecto de negocio ocurre exactamente una vez. Se logra con dos capas: deduplicacion tecnica por eventId (misma clave -> ignorar) y validacion de estado de negocio (orden ya entregada -> ignorar aunque el eventId sea diferente). Effectively-once no es una garantia del protocolo, es una propiedad que construye el consumidor.

## Fase 3 - Backpressure

### Script ejecutado
```bash
cd services/centro-logistica

node src/backpressure-lab.js --controlled
node src/backpressure-lab.js --saturated
node src/operational-pressure-lab.js --concert
node src/operational-pressure-lab.js --overload
```

### Metricas observadas (escenario --concert / presion alta)

| Metrica | Valor observado |
|---|---|
| sent (telemetria producida) | 35 |
| processed (telemetria procesada) | 15 |
| dropped | 0 |
| buffered (backlog telemetria) | 20 |
| queueDepth (notificaciones) | 5 |
| consumerLag (telemetria) | 20 |

Escenario --overload (sobrecarga extrema):
- Telemetria dropped: 32 de 50 producidos
- Orders rejected: 20 de 30
- Audit dropped: 0 (nunca se descarta)
- EntregaCompletada criticalDropped: 0 (nunca se descarta)

### Politica por flujo

| Flujo AURA | Se puede descartar? | Politica propuesta |
|---|---|---|
| Telemetria frecuente | Si | Buffer bounded + sampling/dropping controlado. Si el buffer se llena, se descartan paquetes de posicion (la siguiente lectura reemplaza a la anterior). |
| Alerta de bateria baja | No | Cola con prioridad alta. No se descarta; si el buffer esta lleno se bloquea hasta procesar. |
| EntregaCompletada | No | Cola persistente con retry. Efecto critico de negocio — nunca se descarta silenciosamente. |
| Notificaciones | Si (con limites) | Cola bounded con retry limitado. Se puede diferir o reintentar; si se agota la cola se rechaza con backpressure al productor. |
| Auditoria | No | Escritura garantizada. Nunca se descarta; puede degradar precision temporal pero el registro debe existir. |

### Justificacion tecnica

**Que indica queueDepth?**
La cantidad de trabajos acumulados en la cola esperando ser procesados. Un queueDepth creciente indica que el consumidor es mas lento que el productor. Si no se controla, la cola crece sin limite hasta agotar memoria.

**Que indica consumerLag?**
La diferencia entre lo que el productor genero y lo que el consumidor proceso. En el escenario --concert, lag=20 significa que hay 20 paquetes de telemetria que llegaron pero aun no se procesaron. Un lag alto sostenido indica que el consumidor no puede seguir el ritmo del productor.

**Por que una cola no significa capacidad infinita?**
Una cola en memoria esta limitada por la RAM disponible. Una cola sin limite (unbounded) puede agotar la memoria del proceso y causar un crash total del servicio, que es peor que rechazar trabajo controladamente. Por eso se usan colas bounded: cuando se llena, se aplica backpressure al productor en lugar de seguir aceptando.

**Que flujo puede usar sampling o dropping controlado?**
La telemetria frecuente de posicion. Si un drone envia 100 paquetes por segundo y el consumidor solo puede procesar 50, descartar los 50 excedentes es aceptable porque la siguiente lectura de posicion sigue siendo util. No hay perdida de negocio.

**Que flujo no deberia descartarse?**
EntregaCompletada y Auditoria. EntregaCompletada tiene efecto irreversible de negocio (liberar drone, cerrar orden). La auditoria es un requisito legal. Descartar cualquiera de estos silenciosamente genera inconsistencia de estado o incumplimiento normativo.

## Fase 4 - Patrones de comunicacion y naming

### Matriz de patrones

| Flujo AURA | Patron recomendado | Justificacion |
|---|---|---|
| Crear orden desde cliente | request/response | El cliente necesita confirmacion inmediata (id de orden, estado). La operacion es sincrona por naturaleza. |
| Planificar ruta | request/response | centro-logistica necesita la ruta antes de poder guardar la orden. Sin respuesta no hay flujo posible. |
| Asignar mision cuando hay pico de demanda | cola | Desacopla la asignacion del pico de carga. Los trabajos se encolan y se procesan al ritmo del consumidor sin perder solicitudes. |
| Telemetria de drones | streaming (gRPC) | Los drones emiten datos continuamente. Abrir una conexion por paquete seria inviable. Un stream mantiene la conexion abierta y envia miles de paquetes eficientemente. |
| Dashboard en tiempo real | streaming | El dashboard consume actualizaciones continuas de posicion y estado. |
| EntregaCompletada | pub/sub | Es un hecho de negocio que interesa a multiples consumidores (logistica, auditoria, notificaciones). Pub/sub desacopla al productor de los consumidores. |
| Auditoria | pub/sub o cola | Consume eventos de multiples fuentes de forma independiente. No bloquea el flujo principal y garantiza registro persistente. |

### Naming y discovery

- **URL interna encontrada para planificador-rutas:** `http://planificador-rutas:8000` (en `docker-compose.yml`)
- **Usa nombre logico o direccion fisica?** Nombre logico — Docker Compose resuelve `planificador-rutas` al contenedor correspondiente via DNS interno.
- **IPs hardcodeadas o localhost en comunicacion interna?** Si — en `route-planner-client.js` existe el fallback `"http://127.0.0.1:8003"` como valor por defecto cuando no se configura la variable de entorno. En produccion con Docker esto nunca se usaria, pero es un antipatron: si alguien corre el servicio sin la variable de entorno, apunta a localhost en lugar del servicio real.
- **Cambios realizados:** El fallback `127.0.0.1:8003` se mantiene solo para desarrollo local fuera de Docker. En Docker Compose la variable `PLANIFICADOR_RUTAS_URL=http://planificador-rutas:8000` sobreescribe correctamente el valor. No se elimino el fallback para no romper los tests locales, pero se documento el riesgo.

### Justificacion tecnica

**Por que hardcodear IPs es peligroso?**
Las IPs de contenedores cambian cada vez que Docker los recrea. En Kubernetes, las IPs de pods son efimeras por diseño. Si se hardcodea una IP, el servicio falla silenciosamente apuntando a un nodo muerto o a otro servicio distinto que reutilizo esa IP.

**Que problema resuelve usar nombres de servicio?**
El nombre logico (`planificador-rutas`) es resuelto por el DNS interno de Docker/Kubernetes al IP actual del contenedor en cada llamada. Si el contenedor se reinicia con nueva IP, el nombre sigue funcionando sin cambiar configuracion.

**Que pasa con retries si apuntan a un nodo muerto?**
Los retries consumen todos sus intentos contra el mismo nodo muerto sin posibilidad de exito. Con nombres logicos y un load balancer o service mesh, los retries pueden resolverse a un nodo sano distinto. Apuntar a una IP fija convierte los retries en desperdicio garantizado de tiempo y recursos.

## Fase 5 - Cierre tecnico

### Decision tecnica mas importante que aplicaste

Implementar backoff exponencial con jitter en el cliente de planificador-rutas. El backoff lineal original (`backoffMs * attempt`) crecia demasiado lento y no protegia contra thundering herd. El exponencial con jitter distribuye los reintentos de multiples instancias en el tiempo, reduciendo la presion sobre el servicio destino justo cuando mas lo necesita.

### Riesgo principal que mitigaste

La duplicacion de efectos de negocio por retry sin idempotencia. Sin `Idempotency-Key`, un timeout en la respuesta del planificador (que si proceso la solicitud) hubiera generado una segunda mision para la misma orden al reintentar. Con la clave basada en `order.id`, todos los reintentos son seguros porque el planificador puede detectar y descartar duplicados.

### Que quedo pendiente para una siguiente unidad

- Persistencia real de eventos: el event store de idempotencia es in-memory y se pierde al reiniciar el servicio. En produccion necesita respaldarse en una base de datos.
- Circuit breaker: actualmente si planificador-rutas falla, centro-logistica reintenta hasta agotar los intentos. Un circuit breaker cortaria el flujo mas rapido y evitaria saturar un servicio ya caido.
- Propagacion de X-Correlation-Id a todos los servicios: hoy solo se propaga de centro-logistica a planificador-rutas. Gestor-flota y monitor-telemetria no participan del tracing.

### Que mejorarias si tuvieras mas tiempo

- Agregar un header `X-Request-Id` separado del `X-Correlation-Id` para distinguir entre el identificador de la operacion de negocio (correlacion) y el identificador del intento HTTP especifico (request).
- Implementar circuit breaker con estados closed/open/half-open para proteger mejor la comunicacion con planificador-rutas bajo presion sostenida.
- Persistir el event store de `EntregaCompletada` en Redis o base de datos para sobrevivir reinicios del servicio sin perder el historial de eventos procesados.
