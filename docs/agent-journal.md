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
En Windows un antivirus, el indexador o una copia de seguridad pueden tener el
archivo abierto un instante: un `EPERM`, `EBUSY` o `EACCES` al sincronizar o al
renombrar se reintenta hasta 4 veces (10, 20, 40 y 80 ms, como máximo 150 ms con
el proceso detenido, porque la publicación es síncrona). Cualquier otro error, o
uno que no se despeja, cierra el diario como antes. El snapshot publicado sigue
siendo el anterior; el temporal `.writing-*` queda y lo elimina el arnés. Solo se lee el snapshot publicado
(AES-256-GCM, IV aleatorio, ruta canónica autenticada). Incluye instalación,
perfiles, máximo por entorno/origen/agente/sesión, intentos y marcas de intentos
finalizados. La prueba está en el mismo mensaje autenticado que su propietario,
impresora, serie, binding, trabajo y resultado. Nunca se guarda el ZPL. El arnés
es responsable de proteger el directorio y la clave; esto no implementa DPAPI,
detección de restauración integral de backups ni soporte de producción.

Retención: las marcas de intentos terminados solo impiden reenviar un claim
repetido de un intento ya tratado. BE04 repite un claim solo para el mismo
`requestId`, es decir, para los intentos más recientes; se conservan las
últimas 1024 (unos 56 KB) y se eliminan las más antiguas en el mismo commit.
Sin poda, un año a un trabajo por minuto dejaría unos 9,6 MB por commit (44 ms
solo en serializar, cifrar y escribir, antes de fsync).

Costo de un commit (cifrado, escritura, fsync del archivo, renombrado y fsync del
directorio de todo el snapshot), medido en macOS/APFS con Node 24 y 50 commits:
mediana 6 ms, p95 6–9 ms, máximo 10 ms, casi igual con 0, 256, 1024 o 4096
marcas: domina fsync. Un intento completo publica unas 13 veces (barrera de
credencial antes y después de cada una de las 4 solicitudes, `claim`,
`starting`, `sending`, `receipt` y el cierre) y un ciclo de inventario 2. Falta
medirlo en la PC Windows de pruebas antes de T8 (FlushFileBuffers en disco
mecánico puede superar 20 ms por commit); si supera ~20 ms, la mitigación
propuesta es juntar en un solo commit la barrera de credencial y la fase que la
sigue, manteniendo el orden «confirmar antes de la llamada».

Notas de Windows que quedan para T8 (el diario es solo de simulación):

- Un PID reciclado hace que la comprobación `process.kill(pid, 0)` vea vivo al
  dueño anterior: la apertura se bloquea (falla segura, nunca dos dueños) hasta
  que ese proceso termine. Tras una caída del servicio y un reinicio del equipo
  puede pasar; se resuelve cerrando ese proceso o reiniciando de nuevo. No se usa
  la hora de arranque del equipo para descartarlo porque depende del reloj local.
- Sin `process.getuid` (Windows) no se comprueba dueño ni permisos del
  directorio: el arnés debe crearlo con una ACL privada. El almacén real de T8
  usa el perfil protegido de Windows, no este diario.
- Windows no permite sincronizar el directorio desde Node: el renombrado no
  sobrevive con certeza a un corte de energía, solo a una caída del proceso.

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

Inventario e intentos de un perfil nunca se superponen. Un intento pedido
mientras corre un ciclo de inventario devuelve `blocked` (lo retoma la ronda
siguiente). Un ciclo que encuentra intentos en curso no se descarta: corre apenas
termina el último, así el heartbeat no se pierde y la PC sigue presente (TTL de
30 s en BE04). Con intentos de 12 s en cada ronda de 15 s el mayor intervalo
entre heartbeats medido es 15 s (sin diferir: 30 s).

Cada ronda examina primero producción. Una serie solo admite un intento a la vez,
desde antes del claim hasta la respuesta final. Otras series progresan en paralelo.
Las solicitudes simultáneas de un perfil comparten la barrera de credenciales:
un rechazo invalida la restauración por cualquier otra respuesta. Antes de entrar
en start se vuelve a comprobar la prioridad. Un intento iniciado tiene preferencia
para conciliación sin envío, incluso tras reiniciar con otro UUID de impresora.

Un 204 de BE04 también puede significar cola ocupada. No existe prueba positiva
de cola libre para una serie compartida: **no se inicia capacitación en ella**.
BE-03 responde impresora `null` con generación 0 solo para una serie que no puede
vincular (duplicada o en conflicto); una impresora real de producción se vincula
sola y pasa a generación 1 o más. Por eso toda fila que informa producción, con o
sin impresora y con cualquier generación, cuenta como de producción. Como ambos
perfiles usan el mismo adaptador de la PC, el perfil de producción informa toda
impresora que capacitación podría ver: **capacitación solo se simula en una
instalación sin perfil de producción configurado ni registrado nunca en este
diario**. Omitir el perfil de producción después no libera nada. La capacitación
física está apagada (S2, `TRAINING_PHYSICAL_ENABLED`); si algún día se habilita,
requiere una impresora exclusiva en una PC cuyo perfil de producción nunca la
informe, es decir, una PC sin producción. Las pruebas con varias impresoras usan
dispositivos sintéticos `sim:<número>`.

## Procesamiento

1. `await agent.tick()` actualiza los perfiles y `agent.bindings(env)` devuelve
   copias vigentes. Un cambio de titularidad observado invalida la prueba aunque
   no haya despacho en ese ciclo. No se comparte autorización entre entornos.
2. `await agent.processOne(env, printerId)` procesa **un** intento bajo el binding
   de ese perfil. Primero reconcilia su entrada previa. `blocked` no autoriza IO;
   `pending` conserva la barrera para otro ciclo. Se aplica el mismo planificador
   que en `poll()`. No hay vía de capacitación física.
3. Antes de claim se confirma `requestId`; si se pierde la respuesta solo se
   repite ese claim. Se comprueban modo, hash, identidad, copias y plazos. Los
   plazos de BE04 (`expiresAt`, `leaseUntil`) son de su reloj y nunca se comparan
   con el reloj de pared local: cada respuesta trae el encabezado `Date` del
   servidor (Node lo envía siempre; detrás de nginx es el del proxy), y el plazo
   se convierte en un instante del reloj monótono (`performance.now`) medido
   desde que salió la solicitud, menos 2 s de margen (resolución de 1 s del
   encabezado y deriva entre proxy y base). Ya vencido según el propio `Date` de
   la respuesta: `expired` o `conflict` antes de start. Sin `Date` válido no hay
   veto por tiempo y decide el backend. Un reloj local adelantado o atrasado
   (±31 s, ±60 s probados) no cambia nada. El backend autoriza start y renew. Un 409 a claim, start o renew (o a un `fail` por
   `definitelyNotSent`) devuelve `conflict`: no se enviaron bytes, se descarta la
   reserva local sin cuarentena y el backend decide el estado del trabajo. BE04
   responde el mismo 409 a lease vencido, binding obsoleto o token ajeno; no se
   distingue una pérdida de titularidad de un conflicto pasajero, y ninguno de
   los dos autoriza enviar. No prueba caducidad.
4. Se confirma `starting` antes de start y `sending` antes de una única llamada al
   simulador con el snapshot íntegro. Justo antes de esa llamada se vuelve a
   comprobar, en el reloj monótono, el lease de la respuesta de renew (no el de
   start) y el vencimiento del trabajo: si el menor de los dos venció o le quedan
   menos de 2 s mientras se publicaba `sending`, no se envía y se informa `fail`
   con `definitelyNotSent`. Solo `definitelyNotSent` da lugar a `fail` con
   `TRANSPORT_PRE_SEND`; el backend decide `queued` o `failed`, también si llega
   después de que su barrido dejó el trabajo `uncertain` por lease vencido
   (no envío tardío de BE04, mismo intento).
5. Resultado y prueba se confirman antes de `ack`, `fail` o `uncertain`. Tras
   respuesta perdida solo se repite el mismo recibo y se valida el resultado
   inmutable. `simulated` no confirma impresión. BE04 acepta un resultado con la
   prueba del intento aunque la impresora se haya retirado o cambiado de titular.

## Fases del diario

Cada intento tiene una sola entrada por entorno e impresora. La fase se confirma
en disco antes de la llamada que la sigue.

| Fase | Se confirma antes de | Puede haber bytes enviados | Cómo termina |
|---|---|---|---|
| `claim` | claim (con `requestId`) | No | 204 o snapshot vencido: termina. 401/403/404/409/422, snapshot inválido o intento ya terminado: se descarta. Respuesta perdida: se repite el mismo `requestId`. Cambio de titularidad o sesión: se descarta. Nunca `uncertain` ni `quarantined`. |
| `starting` | start y renew | No | Start rechazado o 401/403: se descarta. Cualquier otra interrupción (respuesta perdida, lease inválido, titularidad perdida, caída del proceso, 409 al renovar): recibo `fail` con `definitelyNotSent`. Nunca `uncertain` ni `quarantined`. |
| `sending` | la única llamada al simulador | Sí, desde aquí | Lease, vencimiento o titularidad vencidos antes de llamar: `fail` con `definitelyNotSent`. Resultado `accepted`: `ack`; `definitelyNotSent`: `fail`; otro resultado, excepción o caída: `uncertain`. |
| `receipt` | `ack`, `fail` o `uncertain` | Según el resultado guardado | 200 `simulated`, `queued` o `failed`: termina. 200 `uncertain`: pasa a `uncertain`. Respuesta perdida: se repite el mismo recibo, aunque la impresora no esté lista o no aparezca (AC10). 401/403/404/409/422: un `fail` se descarta; cualquier otro resultado pasa a `quarantined`. Cambio de titularidad de un recibo que no es `fail`: `quarantined`. |
| `uncertain` | — | Quizás | Bloqueo persistente: BE04 tiene el trabajo `uncertain` para este intento. Solo lo libera la regla de resolución. |
| `quarantined` | — | Quizás | Bloqueo persistente: intento posiblemente enviado cuya titularidad cambió o no se puede verificar (sesión nueva, generación distinta, serie o puerto ambiguos, rechazo del recibo, revocación o nuevo vínculo). Solo lo libera la regla de resolución. |

Un bloqueo `uncertain` o `quarantined` impide reservas para su impresora y su
serie en ambos entornos (D20), incluido un residuo de capacitación sobre una
serie compartida con producción.

## Regla de resolución (U2)

En cada ciclo de inventario, después de un heartbeat correcto y dentro de la
misma barrera sin credencial, el agente consulta `POST /api/print-agents/attempts`
con los intentos bloqueados de ese entorno (como máximo 32 por lectura, 5 s de
espera). Solo pregunta por entradas del mismo origen y del mismo `agentId` que la
sesión vigente. Si algo sigue bloqueado o la lectura falla, espera más antes de
volver a preguntar (10 s duplicando hasta 160 s, con fracción aleatoria); al
liberar todo vuelve al ritmo normal. Una persona que resuelve en Trazamar puede
tardar hasta unos 4 minutos en verse reflejada.

Una entrada se libera (intento marcado como terminado, impresora y serie libres)
solo si la respuesta es válida y cerrada, corresponde al mismo intento y al mismo
trabajo, y ese trabajo ya **no** está `claimed`, `printing` o `uncertain` con
este intento: una persona lo resolvió (`confirmed` o `failed`), o BE04 lo volvió
a poner en cola, lo falló, lo venció o lo asignó a otro intento. Con
`found: false`, otro trabajo, un estado desconocido, una respuesta malformada,
un error HTTP o sin respuesta, el bloqueo se mantiene. Liberar nunca reenvía: el
intento queda terminado y un claim que lo repita se descarta sin enviar.

Identidad tras un nuevo vínculo: BE04 identifica al agente por instalación. Volver
a vincular la misma instalación conserva la fila del agente (nueva sesión y nueva
credencial), y la credencial nueva puede leer los intentos de la sesión anterior,
así que las entradas viejas siguen la misma regla. Límites y acción del operador:

- Si el registro devuelve otro `agentId` (por ejemplo, la base de BE04 se
  restauró o es otro entorno), las entradas viejas nunca se consultan ni se
  liberan.
- Si BE04 responde `found: false` para un intento (base restaurada, otro
  entorno), la entrada no se libera.
- Si se quitó el perfil de capacitación, sus residuos no se pueden consultar y
  siguen bloqueando esa serie también para producción.

En esos casos, primero verificar en la impresora y en Trazamar qué se imprimió;
luego volver a configurar el perfil que falta para que la regla lo resuelva o,
como último recurso, reiniciar el diario (nueva instalación y nuevo vínculo, se
pierden los contadores y el `installationId`).

Validación: `node --test tests/*.test.js` y `npm run test-parser`.
