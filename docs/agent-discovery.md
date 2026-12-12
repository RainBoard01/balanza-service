# AG-02 · Inventario simulado

Módulo aislado, sin activar en el servicio. No modifica la balanza ni Browser Print. Solo en pruebas con almacén y transporte sintéticos, pasar a `createAgent` de [AG-01](agent-profiles.md) la opción `discovery: { mode: 'simulator', adapter: createSimulator() }`. La fábrica está en `src/printing/simulator.js`. Sin esa opción, con otro modo o con una instancia ajena a la fábrica no se consulta ningún dispositivo. No hay selección automática, fallback, envío, listeners ni acceso a hardware. El dueño del simulador lo cierra después de drenar el agente; no reutilizar adaptadores cerrados.

Al seleccionar `mode: 'simulator'`, `createAgent` exige el `store` original de `simulationStore` y un transporte `request` de prueba. Rechaza el almacén Windows, envoltorios, copias, proxies y `globalThis.fetch`. Todos los perfiles deben usar orígenes HTTPS canónicos bajo `.invalid` o `.test`, o en `localhost`, `127.0.0.1` o `[::1]`, con puerto opcional. Si falla una condición, lanza `TypeError` antes de iniciar cualquier perfil: «La simulación requiere un entorno de prueba aislado.». No hay fallback.

`simulationStore({ production: { origin, registration }, training: { origin, registration } })` de `src/agent` copia perfiles sintéticos ya vinculados. Omitir los no usados. `registration` contiene `agentId`, `agentToken` y `sessionGeneration` de prueba; nunca usar datos reales. Cada perfil admite una `sequence` inicial y `failWrite: 'reserve'` o `'restore'` para probar fallos antes del envío o al restaurar la sesión. La referencia congelada solo expone `status(env)` con `{ sequence, linked }`, sin credenciales. Reutilizarla después de `await agent.stop()` conserva UUID, marcas y secuencias al recrear el agente, incluso en ciclos sin discovery. Sigue exigiendo transporte de prueba. Es memoria del proceso, no persistencia en disco ni acceso a DPAPI.

`request` debe ser la función congelada original de una de estas dos fábricas de `src/agent`. No se admiten callbacks, wrappers, proxies ni funciones reenlazadas:

- `scriptedTransport(fixtures)` no hace IO. Recibe datos sintéticos por origen: `{ [origin]: { agentToken, heartbeat: { body }, discover: [{ status: 503 }, { body: inventoryAck }] } }`. Cada ruta admite una respuesta fija o una lista consumida en orden. El estado predeterminado es 200; `{ lost: true }` o una respuesta ausente simulan un corte. `request.history()` copia las solicitudes para las pruebas: indica si el bearer coincide con el sintético, sin mostrar token ni código de registro. Solo conserva el cuerpo del inventario simulado.
- `loopbackTransport('https://127.0.0.1:8443')` permite integración explícita con un único origen idéntico en el perfil. Solo acepta HTTPS en `127.0.0.1`, con puerto opcional. Usa `node:https` sin DNS, redirecciones ni transporte personalizado. Requiere un certificado válido para la IP y una cadena de confianza local. Nunca utilizar credenciales reales. Las pruebas verifican la construcción y el rechazo de otros destinos, sin abrir conexiones.

El adaptador de fábrica está congelado: no se puede sustituir `discover`. Para probar inventarios sintéticos, `createSimulator({ devices })` copia los datos al construirlo y devuelve una copia nueva en cada lectura. Usar solo datos planos, nunca callbacks. Esta opción solo modifica el inventario de prueba, no `getStatus` ni `sendRaw`.

## Comportamiento

- Cada ciclo de 10 s con heartbeat válido toma una lectura completa por perfil mediante `discover()`. Para observar un cambio en pruebas se puede llamar a `tick()` explícitamente. Llamadas concurrentes comparten el ciclo activo por perfil. Después de `stop()` incluso un `tick()` explícito queda bloqueado hasta `start()`.
- `POST /api/print-agents/discover` usa el origen HTTPS y bearer del perfil, sin redirección y con plazo HTTP de 5 s. Solo envía `sessionGeneration`, `sequence` y `devices` (nativeId, status, serial y model opcional). Máximo 100 dispositivos y 65536 bytes. Una lista vacía confirma retirada; una excepción, identificador repetido, campo inválido o exceso de tamaño descarta el reporte entero, sin simular retirada. No se registran cuerpos, errores del adaptador ni secretos.
- `sequence` se reserva en la marca protegida sin token antes del heartbeat y se restaura junto a la sesión. Puede haber saltos. Un perfil anterior sin contador comienza en 1, un nuevo vínculo inicia su propia secuencia. Un contador inválido o agotado bloquea el perfil. No ejecutar dos procesos sobre el mismo almacén. Ante caída entre escrituras o 401/403/409, seguir la recuperación `relink` de AG-01; no restaurar copias antiguas. La exclusión de procesos y la prueba real de DPAPI quedan para la integración Windows.
- `online` confirma el heartbeat, no la disponibilidad de impresoras. Fallos transitorios del inventario mantienen la sesión y aplican la espera de AG-01 (20–160 s más hasta 50 % aleatorio) solo al inventario de ese perfil. Un reporte válido restablece la cadencia. El otro entorno sigue independientemente.
- `agent.bindings(env)` devuelve una copia de `Map<printerId, {nativeId, serial, sessionGeneration, bindingGeneration, sequence}>`. Requiere respuesta completa de la misma generación y secuencia, identificadores sin duplicar, aprobación y binding del servidor, serie única y estado `ready`. No deduce identidad por modelo, nombre, puerto ni por el último agente. Sin serie se reporta para revisión, pero no se enruta automáticamente ni se migran trabajos. La resolución administrativa y la cola desconectada corresponden al backend.
- La copia es una instantánea, no concede permiso para enviar. Consultar de nuevo antes de usar y cotejar generaciones con la reserva del backend en AG-03. El agente invalida el mapa al iniciar otro ciclo, al parar y a los 30 s desde la lectura; no publica resultados antes de restaurar la sesión. No conservar copias como autorización.

## Verificación y reversión

Desde `balanza-service` con Node 20:

```sh
node --test tests/agent-discovery.test.js tests/agent-profiles.test.js tests/printing-simulator.test.js
npm run test-parser
```

Las pruebas usan respuestas Fetch locales, identificadores sintéticos y reinicios sobre el mismo almacén de prueba. No demuestran impresión física, TLS real, persistencia Windows ni comunicación con Strapi. Para desactivar, omitir `discovery`; se conserva el contador. Para retirar el código, revertir conjuntamente los cambios de AG-02 en `src/agent/`, `src/printing/simulator.js`, prueba y documento. No reutilizar una sesión si una versión anterior perdió su contador; revocar y volver a vincular.
