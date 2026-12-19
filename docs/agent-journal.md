# AG03: diario y planificador de simulación

El diario usa solo módulos incluidos en Node 20.10.0 y Node 24. La prueba TLS
sigue requiriendo `../api-dipromar/node_modules/selfsigned` (deuda: no es
dependencia declarada de este servicio). El diario no se instala,
no arranca automáticamente, no abre perfiles Windows y no admite drivers reales.
`simulationStore(fixtures, { directory, key })` requiere un directorio temporal
privado creado con `mkdtemp` directamente en `os.tmpdir()` y una clave sintética
aleatoria de 32 bytes. El arnés conserva la clave fuera del diario y la entrega
por entrada estándar en cada reinicio. No incluirla en argumentos ni en logs.
El camino real (T8a) abre el diario con `openJournal({ configured: true })` en
`%ProgramData%\TrazamarAgent\journal`, con la clave sellada por DPAPI y la ACL
del directorio verificada antes de abrir: ver [agent-config.md](agent-config.md#diario-y-clave).
Sin estas opciones el almacén en memoria sigue disponible para discovery, pero
no procesa trabajos. Tras `await agent.stop()` satisfactorio, llamar a
`store.close()` antes de volver a abrir. Un almacén durable admite un solo agente.

Usar un directorio local exclusivo del arnés, inicialmente vacío, con enlaces
fuertes y renombrado atómico. **Dueño (V1):** quien abre el diario toma un
manejador exclusivo de `owner.lock` y lo conserva hasta `close()` (macOS:
`O_EXLOCK`, un flock; Windows: un manejador que no comparte nada,
`UV_FS_O_EXLOCK`). El sistema lo suelta en cuanto el dueño termina, de
cualquier forma: el proceso sale o lo matan, se corta la luz, o termina su hilo
(Node cierra los descriptores de un worker al terminar, también por excepción,
rechazo no manejado o falta de memoria: `trackUnmanagedFds`, que runner.js fija).
Con el manejador tomado por otro (proceso o hilo, siempre vivo) la apertura falla
con «Diario ocupado.» (`code: 'JOURNAL_BUSY'`); libre, ningún dueño anterior
sigue vivo, diga lo que diga el PID de su registro: ni un PID reutilizado tras
un corte de luz ni el PID del propio servicio tras caerse el hilo bloquean. Se
eligió esto y no comparar la hora de arranque del proceso o del equipo porque
no depende del reloj ni de PowerShell (Node no da la hora de inicio de otro
PID). Linux no tiene apertura exclusiva en Node: allí el diario no abre
(«Diario no disponible en esta plataforma.»). Cada apertura publica además una
generación inmutable autenticada (enlace sin reemplazo) y `close()` su enlace de
cierre antes de soltar el manejador; una generación sin cierre solo indica una
parada no limpia. `owner.lock` y las generaciones nunca se borran. El arnés
elimina el directorio completo al terminar las pruebas.

Se escribe un temporal exclusivo, se sincroniza el archivo, se renombra en el
mismo directorio y se sincroniza el directorio en POSIX. Windows no expone fsync
de directorios en Node: allí un corte de energía puede devolver un snapshot
anterior (por ejemplo `starting` aunque después se publicó `sending` y se llamó
al simulador). Ver «Durabilidad y parada no limpia». Por eso `durable` vale
`false` en Windows y `durable: true` allí se rechaza al abrir, antes de tocar el
disco, con «Diario durable no disponible en Windows.» (antes reintentaba el fsync
del directorio unos 150 ms con el proceso detenido y cerraba el diario). Se
eligió rechazar y no degradar en silencio: quien pide durabilidad se entera de
que no la tiene; el valor por defecto ya aplica la regla de parada no limpia.
Solo las pruebas pueden inyectar `flushDirectory` para ejercitar la recuperación
POSIX en Windows (`durable` de `tests/fixtures/printing/restart.js`).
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
es responsable de proteger el directorio y la clave. En el camino real la clave
la sella DPAPI y la ACL la verifica `aclProbe` (T8a); no hay detección de
restauración integral de backups.

Retención: las marcas de intentos terminados solo impiden reenviar un claim
repetido de un intento ya tratado. BE04 repite un claim solo para el mismo
`requestId`, es decir, para los intentos más recientes; se conservan las
últimas 1024 (unos 56 KB) y se eliminan las más antiguas en el mismo commit.
Sin poda, un año a un trabajo por minuto dejaría unos 9,6 MB por commit (44 ms
solo en serializar, cifrar y escribir, antes de fsync).

Costo de un commit (cifrado, escritura, fsync del archivo, renombrado y fsync del
directorio de todo el snapshot), medido en macOS/APFS con Node 24 y 50 commits:
mediana 6 ms, p95 6–9 ms, máximo 10 ms, casi igual con 0, 256, 1024 o 4096
marcas: domina fsync. Desde U5 (L38) la credencial queda guardada y no se
escribe alrededor de cada solicitud: un intento completo publica 5 veces
(`claim`, `starting`, `sending`, `receipt` y el cierre; antes 13, con la barrera
de credencial antes y después de cada una de las 4 solicitudes) y un ciclo de
inventario 1 (la reserva de secuencia; antes 2), o ninguna si no corresponde
inventario. Un sondeo de capacitación simulada con la cola vacía no escribe
nada (antes 2: reserva y cierre); su reserva se escribe recién cuando la
respuesta del claim puede traer un trabajo (o se pierde), para repetir el mismo
`requestId`. La medición en Windows (L41) se hizo con la versión anterior:
repetirla con esta.

Notas de Windows que quedan para T8 (el diario es solo de simulación):

- El dueño es el manejador exclusivo de `owner.lock` (V1, arriba), no el PID:
  un PID reciclado tras un corte de luz o el hilo caído dentro del mismo
  servicio no bloquean la apertura. Un antivirus que abre ese archivo justo al
  arrancar se reintenta como en C6 (hasta 150 ms); si sigue, el hilo falla con
  `journalBusy` y el runner lo reintenta (5 s a 5 min).
- En Windows no hay dueño ni bits de permiso POSIX: un directorio configurado
  (`configured: true`) solo se abre si la sonda de ACL devuelve `true`
  (propietario SYSTEM/Administradores/TrustedInstaller, nadie más con
  escritura). El directorio de pruebas bajo `os.tmpdir()` no se comprueba allí:
  el arnés debe crearlo con una ACL privada.
- Windows no permite sincronizar el directorio desde Node: el renombrado no
  sobrevive con certeza a un corte de energía, solo a una caída del proceso.
  La recuperación es conservadora (ver abajo).

## Durabilidad y parada no limpia (X2)

`stop()` escribe una marca de parada limpia en el diario solo si todos los
intentos terminaron (drenaje completo) y nadie volvió a llamar a `start()`
mientras tanto; `start()` la borra antes de admitir trabajo, y cada apertura del
diario también. Si la marca no se puede escribir, `stop()` devuelve `false`.
Cada una de estas reglas tiene una prueba de corte de luz (`durable: false`) que
falla si se quita (Z2). Donde el directorio no se puede
sincronizar (Windows, o `durable: false` en las pruebas), si la última parada no
dejó la marca (caída, corte de energía, drenaje vencido, diario cerrado por un
error de escritura), cada registro en `starting` se trata como posiblemente
enviado: pasa a `sending` al abrir, se registra `journal.recover` y se informa
`uncertain` (una persona lo resuelve por la regla de resolución). Tras una
parada limpia, o en POSIX con fsync de archivo y directorio, `starting` sigue
informándose como `fail`/`definitelyNotSent`. Las interrupciones dentro del
mismo proceso (el agente sabe que no envió: respuesta perdida, 503, 409 al
renovar, veto por tiempo o titularidad) se informan `definitelyNotSent` en
cualquier plataforma, en el momento. El alcance sigue siendo el de un diario de
simulación: no protege contra la restauración de un backup ni contra un disco
que mienta sobre fsync.

El origen queda reservado a su perfil: cambiarlo de entorno no reinicia la
secuencia ni permite eludir la revocación. Un origen configurado distinto del
guardado (o tomado del otro perfil) deja el perfil `blocked` con
`originChanged`, sin solicitudes y sin detener el servicio; solo un código nuevo
para ese origen lo mueve (`rebind`), y solo si ningún registro del diario es de
ese perfil con otro origen ni de otro perfil con ese origen (JD-B-102,
[agent-config.md](agent-config.md#cambiar-el-servidor-de-un-perfil-jd-b-102)). La credencial queda guardada durante
las solicitudes de intento (L38): no hay escrituras del perfil alrededor de
ellas. Un 401/403 persiste primero un rechazo sin token (`revoked`) y recién
entonces sigue el intento (descarte o cuarentena); si esa escritura falla, el
perfil queda `blocked`, este proceso no vuelve a usar la credencial y cada ciclo
reintenta la escritura antes de cualquier solicitud. Una caída con una solicitud
en vuelo no exige un nuevo vínculo: la credencial guardada se usa y la primera
solicitud la valida; si estaba rechazada, el backend la vuelve a rechazar y
recién ahí se persiste el rechazo y se pide `relink`. Un error de papel con la misma titularidad solo aplaza el recibo
hasta recuperar disponibilidad. Serie ambigua, conflicto o cambio de titularidad
mantienen la cuarentena.

## Titularidad en el inventario (X1, R1-002)

Cada ciclo compara los registros con todas las filas del reporte. No es cambio
de titular, y el registro se conserva y se reenvía su recibo (`ack`, `fail` o
`uncertain`, AC10): una impresora ausente del reporte, o reportada sin impresora
(`printerId: null`) con la misma serie, el mismo `nativeId` y la misma
generación, que es lo que BE-03 responde para una impresora `offline`,
deshabilitada o no aprobada. Una generación nueva tampoco invalida un resultado:
BE04 acepta `ack`, `fail` y `uncertain` con la prueba del intento sin importar
el binding vigente, así que se reenvían igual (un `starting` se informa como
`fail`); solo una reserva (`claim`) se descarta. Cambio real, que pone en
cuarentena un intento posiblemente enviado (y descarta una reserva): sesión
nueva, la serie bajo otra impresora, otra serie en ese `nativeId`, la serie dos
veces (ambigua) o en estado `conflict`. Una impresora offline que el adaptador
informe sin serie cuenta como otra serie (cuarentena, conservador).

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

Un ciclo diferido no admite intentos nuevos (X5): el heartbeat espera como
mucho a los intentos que ya corrían. Con dos impresoras e intentos de 20 s
escalonados, el mayor intervalo medido es 25 s (antes, más de 30 s).

`poll()` vacía la cola (D3, T9b): una impresora cuyo trabajo terminó (`ack`, o
un `fail` respondido `failed`) pide el siguiente enseguida, ronda tras ronda,
hasta un 204 o cualquier otro resultado (un `fail` respondido `queued` vuelve a
la cola del mismo trabajo y espera el poll siguiente; también los vetos de
reloj, los errores y los bloqueos cortan). Un ciclo de inventario pendiente
corta el vaciado (X5 bloquea intentos nuevos, y un ciclo en curso retira el
inventario); D9 (T9c): apenas termina ese ciclo se lanza otro `poll()`, sin
esperar el temporizador de 15 s (antes una tanda de 10 tardaba 17–25 s en la
PC). El hueco de heartbeat no cambia: el vaciado retomado vuelve a ceder al
ciclo siguiente.
Mientras capacitación vacía su cola, cada ronda vuelve a preguntar primero a
todas las impresoras de producción. Diez trabajos en una impresora terminan en
una sola ronda de `poll()`; con trabajos continuos en dos impresoras el mayor
intervalo medido entre heartbeats sigue en 12 s (máximo admitido 25 s).

Cada ronda examina primero producción y, cuando terminó su parte, capacitación
(una cola vacía libera la serie enseguida). Una serie solo admite un intento a la vez,
desde antes del claim hasta la respuesta final. Otras series progresan en paralelo.
Las solicitudes simultáneas de un perfil comparten la credencial guardada: el
rechazo que recibe cualquiera de ellas se persiste antes de que esa respuesta
siga, y la siguiente solicitud de cualquier otra serie ya no la usa. Antes de entrar
en start se vuelve a comprobar la prioridad. Un intento iniciado tiene preferencia
para conciliación sin envío, incluso tras reiniciar con otro UUID de impresora.

Capacitación (S2, A-017, A-029): **la capacitación es simulada salvo que se pida
lo contrario y se pueda**. Es física solo si `createAgent({ trainingPhysicalEnabled })`
recibe exactamente `true` (refleja `TRAINING_PHYSICAL_ENABLED`, apagado) **y** la
instalación no tiene perfil de producción configurado ni registrado nunca en
este diario (F7 R3: un `rebind` marca `production` en el diario antes de quitar o mover
perfiles y nada lo borra; mientras el perfil sigue presente cuenta igual); el planificador lo deriva en cada intento y no hay otra forma de
pedirlo, así que olvidar el interruptor nunca manda capacitación a una
impresora de producción. La simulada corre en cualquier PC, también con perfil
de producción y sobre una serie compartida, y nunca toca el adaptador físico.

Z1 (JD-A-024, JD-B-012, R1-008): un intento de capacitación simulada queda
marcado como tal en el diario y **nunca reserva la serie física**: no toma ni
espera el candado de serie de producción, y ninguno de sus registros (ACK
perdido, recibo en cuarentena por un 409, `uncertain`, perfil de capacitación
quitado) bloquea a producción. Producción siempre toma la serie primero; la
capacitación simulada sí espera a un registro de producción en la serie
(se vuelve a comprobar antes de start) y su trabajo ya reclamado se retoma con
el mismo `requestId`. Sus bloqueos solo afectan a su propia impresora de
capacitación hasta la regla de resolución. **La capacitación física** (todavía
no existe adaptador físico, T8) conserva las reglas de reserva: sus registros
bloquean la serie para producción hasta conciliarse. Por qué solo sin
producción: un 204 de BE04 puede
significar cola ocupada y BE-03 responde impresora `null` con generación 0 para
una serie que no puede vincular (duplicada o en conflicto), así que ninguna
serie que producción informe recibe capacitación física. Omitir el perfil de
producción después no lo libera. Las pruebas con varias impresoras usan
dispositivos sintéticos `sim:<número>`.

## Procesamiento

1. `await agent.tick()` actualiza los perfiles y `agent.bindings(env)` devuelve
   copias vigentes. Un cambio de titularidad observado invalida la prueba aunque
   no haya despacho en ese ciclo. No se comparte autorización entre entornos.
2. `await agent.processOne(env, printerId)` procesa **un** intento bajo el binding
   de ese perfil. Primero reconcilia su entrada previa. `blocked` no autoriza IO;
   `pending` conserva la barrera para otro ciclo. Se aplica el mismo planificador
   que en `poll()`. No hay adaptador de capacitación física (T8).
3. Antes de claim se confirma `requestId`; si se pierde la respuesta solo se
   repite ese claim. Se comprueban modo, hash, identidad, copias y plazos. Los
   plazos de BE04 (`expiresAt`, `leaseUntil`) son de su reloj y nunca se comparan
   con el reloj de pared local: cada respuesta trae el encabezado `Date` del
   servidor (Node lo envía siempre; detrás de nginx es el del proxy), y el plazo
   se convierte en un instante del reloj monótono (`performance.now`) medido
   desde que salió la solicitud, menos 2 s de margen (resolución de 1 s del
   encabezado y deriva entre proxy y base). Ya vencido según el propio `Date` de
   la respuesta: `expired` o `conflict` antes de start. Se usa el límite más
   estrecho de todas las respuestas con `Date` (claim, start, renew): una
   respuesta sin `Date` conserva el límite anterior, y un renew con `Date`
   reemplaza el lease más corto de start. Si ninguna trae `Date` no hay veto por
   tiempo y decide el backend; el único límite local que queda es la ventana de
   inventario (30 s desde el último reporte confirmado), que `current()` exige
   antes de cada paso. Un reloj local adelantado o atrasado
   (±31 s, ±60 s probados) no cambia nada. Un reloj del proxy adelantado sí
   produce vetos locales: cada uno se registra (`attempt.veto`) y, tras dos
   seguidos, el perfil deja de pedir trabajos nuevos con espera creciente
   (10 s a 160 s, `attempt.backoff`) y `processOne` devuelve `clockSkew`, en vez
   de gastar en silencio los inicios de cada trabajo; un envío que pasa el
   control reinicia la cuenta. El backend autoriza start y renew. Un 409 a claim
   o start (o a un `fail` por `definitelyNotSent`) devuelve `conflict`: no se
   enviaron bytes, se descarta la reserva local sin cuarentena y el backend
   decide el estado del trabajo. Un 409 al renovar se informa `fail` con
   `definitelyNotSent` (B-006), para que BE04 pueda volver a encolarlo. BE04
   responde el mismo 409 a lease vencido, binding obsoleto o token ajeno; no se
   distingue una pérdida de titularidad de un conflicto pasajero, y ninguno de
   los dos autoriza enviar. No prueba caducidad.
4. Se confirma `starting` antes de start y `sending` antes de una única llamada al
   simulador con el snapshot íntegro. Justo antes de esa llamada se vuelve a
   comprobar, en el reloj monótono, el lease de la respuesta de renew (no el de
   start) y el vencimiento del trabajo: si el menor de los dos venció o le quedan
   menos de 2 s mientras se publicaba `sending`, no se envía y se informa `fail`
   con `definitelyNotSent`. `sendRaw` tiene plazo (T8a): a los 10 s el agente
   aborta el `signal` que recibe el adaptador y a los 11 s deja de esperar
   (dentro del drenaje de 15 s). Sin respuesta a los 11 s el resultado es
   `uncertain`: los bytes pudieron salir. Solo el adaptador puede probar que no
   salió ningún byte: ante el aborto responde `definitelyNotSent` si no empezó a
   enviar y `unknown` si pudo haber enviado algo; nunca `definitelyNotSent`
   después de que pudo salir un byte. Solo `definitelyNotSent` da lugar a `fail` con
   `TRANSPORT_PRE_SEND`; el backend decide `queued` o `failed`, también si llega
   después de que su barrido dejó el trabajo `uncertain` por lease vencido
   (no envío tardío de BE04, mismo intento, dentro de
   `PRINTING_LATE_NOT_SENT_WINDOW_MS`). Fuera de esa ventana BE04 lo guarda como
   evidencia y responde 200 `uncertain`: el agente deja el intento `uncertain`
   (impresora bloqueada) hasta la resolución humana, nunca lo da por terminado.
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
| `starting` | start y renew | No | Start rechazado o 401/403: se descarta. Cualquier otra interrupción (respuesta perdida, lease inválido, titularidad perdida, caída del proceso, 409 al renovar, generación nueva): recibo `fail` con `definitelyNotSent`. Excepción: sin flush de directorio y tras una parada no limpia, se trata como `sending` (X2). Nunca `quarantined`. |
| `sending` | la única llamada al simulador | Sí, desde aquí | Lease, vencimiento o titularidad vencidos antes de llamar: `fail` con `definitelyNotSent`. Resultado `accepted`: `ack`; `definitelyNotSent` (también el del adaptador ante el aborto de los 10 s): `fail`; otro resultado, excepción, caída o sin respuesta a los 11 s: `uncertain`. |
| `receipt` | `ack`, `fail` o `uncertain` | Según el resultado guardado | 200 `simulated`, `queued` o `failed`: termina. 200 `uncertain` (también a un `fail`: BE04 guarda un no envío tardío fuera de `PRINTING_LATE_NOT_SENT_WINDOW_MS` solo como evidencia): pasa a `uncertain`, registrado pero bloqueado hasta la resolución humana. Respuesta perdida: se repite el mismo recibo, aunque la impresora no esté lista, no aparezca, aparezca offline/deshabilitada o con otra generación (AC10, R1-002). 401/403/404/409/422: un `fail` se descarta; cualquier otro resultado pasa a `quarantined`. Cambio real de titularidad de un recibo que no es `fail`: `quarantined`. |
| `uncertain` | — | Quizás | Bloqueo persistente: BE04 tiene el trabajo `uncertain` para este intento. Solo lo libera la regla de resolución. |
| `quarantined` | — | Quizás | Bloqueo persistente: intento posiblemente enviado cuya titularidad cambió o no se puede verificar (sesión nueva, la serie bajo otra impresora, otra serie en el puerto, serie ambigua o en conflicto, rechazo del recibo, revocación o nuevo vínculo). Solo lo libera la regla de resolución. |

Un bloqueo `uncertain` o `quarantined` impide reservas para su impresora y su
serie en ambos entornos (D20), salvo un residuo de capacitación simulada, que
nunca bloquea a producción (Z1). Un residuo de capacitación física sí.

## Regla de resolución (U2)

En cada ciclo de inventario, después de un heartbeat correcto, el agente
consulta `POST /api/print-agents/attempts`
con los intentos bloqueados de ese entorno (como máximo 32 por lectura, 5 s de
espera). Solo pregunta por entradas del mismo origen y del mismo `agentId` que la
sesión vigente. Si la respuesta es válida y algo sigue bloqueado, vuelve a
preguntar a los 15 s (en la práctica cada 20 s, un ciclo de 10 s sí y otro no;
nunca antes de 10 s y como mucho 4 lecturas por minuto frente al límite de 60 de
la API) (D10). Solo una lectura fallida (sin respuesta, HTTP distinto de 200 o
respuesta mal formada) espera más (10 s duplicando hasta 160 s, con fracción
aleatoria); la primera respuesta válida vuelve a los 15 s, y una falla posterior
empieza de nuevo en 20 s. Al liberar todo vuelve al ritmo normal. Una persona que
resuelve en Trazamar se ve reflejada en unos 20 s mientras la API responda.

Una entrada se libera (intento marcado como terminado, impresora y serie libres)
solo si la respuesta es válida y cerrada, corresponde al mismo intento y al mismo
trabajo, y ese trabajo ya **no** está `claimed`, `printing` o `uncertain` con
este intento: una persona lo resolvió (`confirmed` o `failed`), o BE04 lo volvió
a poner en cola, lo falló, lo venció o lo asignó a otro intento. Con
`found: false`, otro trabajo, un estado desconocido, una respuesta malformada,
un error HTTP o sin respuesta, el bloqueo se mantiene. Un 401/403 a esta
consulta persiste el rechazo de la credencial como cualquier otro (`relink`). Liberar nunca reenvía: el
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
- Si se quitó el perfil de capacitación, sus residuos no se pueden consultar:
  los de capacitación simulada ya no afectan a producción (Z1, R1-008); los de
  capacitación física siguen bloqueando esa serie también para producción.

En esos casos, primero verificar en la impresora y en Trazamar qué se imprimió;
luego volver a configurar el perfil que falta para que la regla lo resuelva o,
como último recurso, reiniciar el diario (nueva instalación y nuevo vínculo, se
pierden los contadores y el `installationId`).

## Logs (A-018.6)

`createAgent({ ..., logger })` acepta una función que recibe un objeto por
evento: `{ level, event, ...campos }`. Sin `logger` no se registra nada (T8 lo
conecta al log del servicio). Eventos: `attempt.claim` (`http`, `status`; un
poll vacío, `http=204`, va en `debug`, que el log del servicio descarta con su
nivel `info` por defecto: F3),
`attempt.start`, `attempt.send` (`outcome`), `attempt.recover` (D6: un registro
`sending` hallado al arrancar tras una parada no limpia, `outcome=possiblySent`
`reason=uncleanStop`; este proceso no envió nada), `attempt.receipt` (`action`,
`http` o `status`), `attempt.veto` (`reason`: `expired`, `lease`, `deadline` u
`ownership`), `attempt.backoff`, `attempt.drop`, `attempt.quarantine`,
`inventory.sequence` (`reason`: `stale` o `fallback`; `count`: la secuencia
guardada tras un 409 al inventario), `environment.gate` (`reason`: `allowed`,
`unknown` o `notAllowed`; `environment`: el `ENVIRONMENT_ID` del backend),
`journal.quarantine` y `journal.drop` (`reason`: `session`, `device`,
`ambiguous` o `generation`), `journal.release`, `journal.recover` y
`journal.error` (`code`), `agent.link` (F6b: resultado de una entrega de
código, `status` `linked`, `rejected`, `alreadyLinked` o `failed` y `reason`
`register`, `code`, `http`, `unreachable`, `response`, `store`, `inbox` u
`openRecords`; `reason=result` en `error` si no se pudo escribir
`<perfil>.link-result`) y `agent.state` (F2: `status` del ciclo y `reason`;
se registra al cambiar el estado o el motivo y otra vez cada hora sin cambios,
salvo `online`). `agent.state`: `online` (info); `offline` (warn) con `reason`
`unreachable` (sin respuesta), `http` (más `http`) o `response` (respuesta
inválida); `unlinked` (warn) con `noProfile`; `relink` (warn) con `register`
(más `http` o `errorCode`), `noSession`, `heartbeat`, `discover`, `attempts` o
`attempt` (el rechazo guardado); `blocked` (error) con `store` (más `errorCode`:
`STORE_UNAVAILABLE`, `STORE_EMPTY_OUTPUT` o `STORE_INVALID_JSON`),
`duplicateOrigin`, `origin`, `identity`, `profileMismatch`, `originChanged`, `sequence`, `inbox`,
`session` o `unexpected`. Solo pasan los campos `env`, `printerId`, `jobId`,
`attemptId`, `phase`, `action`, `status`, `outcome`, `reason`, `errorCode`,
`http`, `count`, `code` y `environment`, con números, booleanos o textos de
identificador de hasta 40 caracteres: nunca el ZPL, la credencial, el token del
claim ni el código de vínculo (un token de 43 caracteres no entra). `level` solo
puede ser `debug`, `info`, `warn` o `error` y `event` tiene la forma `grupo.nombre`; otro
valor descarta el evento. Cada entrada es un objeto plano que se clona y se
serializa a JSON sin pérdida; `toPort(port)` la reenvía por `postMessage`
(T8b, [agent-config.md](agent-config.md#logs-hacia-el-hilo-principal)). Un
`logger` que falla no cambia el intento.

Validación: `node --test tests/*.test.js` y `npm run test-parser`.
