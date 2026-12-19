# AG03: diario y planificador de simulación

El diario usa solo módulos incluidos en Node 20.10.0 y Node 24. La prueba TLS
sigue requiriendo `../api-dipromar/node_modules/selfsigned` (deuda: no es
dependencia declarada de este servicio). El diario no se instala,
no arranca automáticamente, no abre perfiles Windows y no admite drivers reales.
`simulationStore(fixtures, { directory, key })` requiere un directorio temporal
privado creado con `mkdtemp` directamente en `os.tmpdir()` y una clave sintética
aleatoria de 32 bytes. El arnés conserva la clave fuera del diario y la entrega
por entrada estándar en cada reinicio. No incluirla en argumentos ni en logs.
Sin estas opciones el almacén en memoria sigue disponible para discovery, pero
no procesa trabajos. Tras `await agent.stop()` satisfactorio, llamar a
`store.close()` antes de volver a abrir. Un almacén durable admite un solo agente.

Usar un directorio local exclusivo del arnés, inicialmente vacío, con enlaces
fuertes, renombrado atómico y un único espacio de PID. Cada apertura publica una
generación inmutable mediante enlace sin reemplazo. Solo se avanza tras verificar
el enlace de cierre de esa generación o comprobar que el PID autenticado ya no
existe (ESRCH). PID reutilizado, permiso insuficiente o estado dudoso bloquean la
apertura. No hay TTL, listener ni borrado de locks. El arnés elimina el directorio
completo al terminar las pruebas, incluidas generaciones y escrituras interrumpidas.

Se escribe un temporal exclusivo, se sincroniza el archivo, se renombra en el
mismo directorio y se sincroniza el directorio en POSIX. Windows no expone fsync
de directorios en Node; el alcance es caída del proceso, no pérdida de energía.
Un fallo de publicación cierra el diario. Solo se lee el snapshot publicado
(AES-256-GCM, IV aleatorio, ruta canónica autenticada). Incluye instalación,
perfiles, máximo por entorno/origen/agente/sesión, intentos y marcas de intentos
finalizados. La prueba está en el mismo mensaje autenticado que su propietario,
impresora, serie, binding, trabajo y resultado. Nunca se guarda el ZPL. El arnés
es responsable de proteger el directorio y la clave; esto no implementa DPAPI,
retención, detección de restauración integral de backups ni soporte de producción.

El origen queda reservado a su perfil: cambiarlo de entorno no reinicia la
secuencia ni permite eludir la revocación. Antes de cada solicitud de intento
se confirma el perfil sin credencial; un 401/403 impide restaurarla aunque falle
la escritura posterior. Si el proceso cae con esa barrera activa, se exige un
nuevo vínculo. Un error de papel con la misma titularidad solo aplaza el recibo
hasta recuperar disponibilidad. Serie ambigua, conflicto o cambio de titularidad
mantienen la cuarentena.

## Planificación por serie (D20)

Con diario y simulador, `start()` ejecuta inventario y una primera ronda de
`poll()`; luego programa inventario cada 10 s y cola cada 15 s. `stop()` impide
reservas e inicios nuevos y drena intentos iniciados. Sin diario no se activa
el sondeo. También se puede ejecutar `tick()` y luego `poll()` manualmente.

Cada ronda examina primero producción. Una serie solo admite un intento a la vez,
desde antes del claim hasta la respuesta final. Otras series progresan en paralelo.
Las solicitudes simultáneas de un perfil comparten la barrera de credenciales:
un rechazo invalida la restauración por cualquier otra respuesta. Antes de entrar
en start se vuelve a comprobar la prioridad. Un intento iniciado tiene preferencia
para conciliación sin envío, incluso tras reiniciar con otro UUID de impresora.

Un 204 de BE04 también puede significar cola ocupada. No existe prueba positiva
de cola libre para una serie compartida: **no se inicia capacitación en ella**.
Solo se simula capacitación en una instalación sin producción registrada o en
una serie distinta nunca asociada a producción, identificada en el inventario
vigente de producción con el mismo nativeId, serie única lista, sin binding y
generación cero, junto a otra impresora con titularidad de producción. Omitir
un perfil previo, perder respuesta o retirar un binding no libera la serie.
Cuenta como titularidad histórica toda fila de producción con impresora o con
generación positiva, aunque la serie sea ambigua, esté en conflicto o no tenga
impresora: esa serie queda para siempre fuera de capacitación en este diario.
Las pruebas con varias impresoras usan dispositivos sintéticos `sim:<número>`.

## Procesamiento

1. `await agent.tick()` actualiza los perfiles y `agent.bindings(env)` devuelve
   copias vigentes. Un cambio de titularidad observado invalida la prueba aunque
   no haya despacho en ese ciclo. No se comparte autorización entre entornos.
2. `await agent.processOne(env, printerId)` procesa **un** intento bajo el binding
   de ese perfil. Primero reconcilia su entrada previa. `blocked` no autoriza IO;
   `pending` conserva la barrera para otro ciclo. Se aplica el mismo planificador
   que en `poll()`. No hay vía de capacitación física.
3. Antes de claim se confirma `requestId`; si se pierde la respuesta solo se
   repite ese claim. Se comprueban modo, hash, identidad, copias y plazos. El
   reloj local solo puede vetar (`expired` antes de start); el backend autoriza
   start y renew. Un 409 a claim, start o renew (o a un `fail` por
   `definitelyNotSent`) devuelve `conflict`: no se enviaron bytes, se descarta la
   reserva local sin cuarentena y el backend decide el estado del trabajo. BE04
   responde el mismo 409 a lease vencido, binding obsoleto o token ajeno; no se
   distingue una pérdida de titularidad de un conflicto pasajero, y ninguno de
   los dos autoriza enviar. No prueba caducidad.
4. Se confirma `starting` antes de start y `sending` antes de una única llamada al
   simulador con el snapshot íntegro. Justo antes de esa llamada se vuelve a
   comprobar el lease de renew y el vencimiento del trabajo: si vencieron
   mientras se publicaba `sending`, no se envía y se informa `fail` con
   `definitelyNotSent`. Tras caída en cualquiera de estas fases se
   informa incertidumbre, nunca se repiten bytes. Solo `definitelyNotSent` da
   lugar a `fail` con `TRANSPORT_PRE_SEND`; el backend decide `queued` o `failed`.
5. Resultado y prueba se confirman antes de `ack`, `fail` o `uncertain`. Tras
   respuesta perdida solo se repite el mismo recibo y se valida el resultado
   inmutable. `simulated` no confirma impresión. Un ACK tardío `uncertain` y la
   cuarentena `quarantined` son bloqueos persistentes sin resolución automática.

Validación: `node --test tests/*.test.js` y `npm run test-parser`.
