# Configuración del agente (T8a, T8b)

Camino real del agente: `createRuntime({ config, env, logger })` de
`src/agent/runtime.js`. Usa el almacén de Windows (`windows-store.js` /
`profile-store.ps1`), el diario en `%ProgramData%\TrazamarAgent\journal` con su
clave sellada por DPAPI, el adaptador **simulador** y `fetch` de Node (HTTPS
real) hacia los backends configurados. BalanzaService lo ejecuta en un
`worker_thread` (ver [Hilo del agente](#hilo-del-agente-t8b)). Tras `await
agent.stop()`, llamar a `agent.close()` para liberar el diario.

## Activarlo en una estación

Lo hace un administrador, una vez por equipo:

1. «Configurar Balanza Service»: en el bloque `agent` de `config.json`, poner
   el origen HTTPS del backend de prueba en `origins`, su `ENVIRONMENT_ID` en
   `simulatorAllowedEnvironments` y `"enabled": true`. Una instalación anterior
   no trae el bloque: copiarlo del ejemplo de abajo. Sin bloque, o con
   `enabled` distinto de `true`, el agente queda apagado.
2. «Reiniciar Servicio». En `logs\service.log` aparecen las líneas
   `[agente] …`; un bloque inválido deja `[agente] Configuracion del agente
   invalida: <clave>. El agente no se inicia; la balanza sigue.` (sin acentos, D7).
3. En Trazamar, «Vincular PC nuevo» da un código de 8 dígitos; en la estación,
   «Vincular agente de impresion» lo entrega (ver
   [soporte del instalador](soporte-instalador.md)).

Para apagarlo: `"enabled": false` y reiniciar. La credencial y el diario quedan
en `%ProgramData%\TrazamarAgent`.

## Bloque `agent`

`parseAgentConfig(raw)` de `src/agent/config.js` valida el bloque. Es estricto:
cualquier clave desconocida o valor inválido rechaza el bloque entero con
`TypeError` «Configuración del agente inválida: <clave>.» (nombra la clave,
nunca el valor). El hilo solo arranca con `enabled: true` y el bloque válido;
la balanza no depende de esto. El `config.json` que instala una instalación
nueva trae este bloque con `enabled: false`; una actualización nunca cambia el
`config.json` de la estación.

```json
{
  "agent": {
    "enabled": false,
    "adapter": "simulator",
    "origins": { "production": "https://staging.example.com" },
    "simulatorAllowedEnvironments": ["staging"]
  }
}
```

| Clave | Tipo | Por defecto | Regla |
|---|---|---|---|
| `enabled` | booleano | `false` | Solo `true` arranca el hilo. Cualquier otro tipo es inválido. |
| `adapter` | texto | — (obligatoria) | Solo `"simulator"`. No existe adaptador físico. |
| `origins` | objeto | — (obligatoria) | Claves `production` y/o `training` (perfiles del agente, no entornos del backend), al menos una. Cada valor es un origen HTTPS canónico (`https://host[:puerto]`, sin `/` final, ruta ni credenciales). Los dos orígenes deben ser distintos. No hay restricción de dominio: puede ser un backend real. |
| `simulatorAllowedEnvironments` | lista de textos | — (obligatoria) | Hasta 16 `ENVIRONMENT_ID` de backend distintos, cada uno `^[A-Za-z0-9][\w.:-]{0,63}$`. Lista vacía: el agente solo envía heartbeats. **Nunca incluir el entorno de producción.** |

`TRAINING_PHYSICAL_ENABLED` (variable de entorno del servicio, como en la API):
solo el texto exacto `true` la activa (`trainingPhysical(env)`); cualquier otro
valor o su ausencia la deja apagada. Con el adaptador simulador ningún trabajo
llega a una impresora: la variable solo cambia la regla de reserva de serie de
la capacitación (ver [AG03](agent-journal.md#planificación-por-serie-d20)).

## Cambiar el servidor de un perfil (JD-B-102)

Cada perfil queda atado al origen con el que se vinculó (perfil guardado y
diario). Si `origins` cambia con «Configurar» (otro servidor, o el mismo origen
pasado de `training` a `production` o al revés), ese perfil queda `blocked` con
`agent.state reason=originChanged` (al cambiar y cada hora), no envía nada y el
servicio sigue arrancando. Los registros de intentos del origen anterior le
pertenecen a ese backend: solo él puede resolverlos.

1. Antes de cambiar: con el servidor anterior todavía configurado, resuelve en
   ese Trazamar los trabajos inciertos de esta PC y espera a que el agente los
   libere (`journal.release` en `logs\service.log`, unos 20 s).
2. Si esta PC ya está vinculada en el Trazamar de destino (pasar un origen de
   `training` a `production` o al revés es el mismo servidor), revócala allí
   (Agentes) **antes** de pedir el código: si no, el registro responde 409
   (`alreadyLinked`, código 57). Para un servidor nuevo no hace falta.
3. Cambia `origins` con «Configurar» y usa «Reiniciar Servicio».
4. «Vincular» con un código del servidor nuevo. El agente lo acepta solo si el
   diario no tiene registros abiertos del origen anterior de ese perfil (ni de
   otro perfil con el origen nuevo); si quedan, lo consume sin enviarlo
   (`failed`/`openRecords`, código 58): vuelve a poner el servidor anterior,
   resuélvelos (paso 1) y entrega otro código. Si no quedan, lo canjea **sin
   tocar nada**: con 401/403, 409, 429, sin respuesta o una respuesta inválida
   el perfil anterior, su credencial y el diario siguen como estaban (volver al
   servidor anterior con «Configurar» lo deja funcionando sin código; la
   credencial anterior nunca se manda al origen nuevo). Solo con 201 y una
   sesión válida: el diario pasa el perfil al origen nuevo (`rebind`, que vuelve
   a exigir que no haya registros abiertos), archiva el perfil anterior
   (`<perfil>.dpapi.archived-<fecha UTC>` en `%ProgramData%\TrazamarAgent`,
   nunca se borra) y guarda la credencial nueva.
5. Revoca la PC en el Trazamar anterior si ya no la usará (en el caso del paso
   2 ya está hecho).

Cortes entre el 201 y la credencial guardada (F7 R1; la sesión nueva queda en
el servidor, sin copia en la PC; el resultado es `failed`/`store`, código 62,
si el agente sigue vivo):

- antes del `rebind`: nada cambió en la PC; el perfil sigue `originChanged`;
- tras el `rebind`, antes de archivar: el perfil guardado sigue con el origen
  anterior y queda `originChanged` (también si vuelves al servidor anterior);
- tras archivar, antes de guardar: el perfil queda `unlinked`.

En los tres casos: revoca la PC en el Trazamar nuevo (la sesión huérfana daría
409) y entrega otro código; el agente rehace los pasos que falten. Nada se
envía con una credencial de otro origen y nada se borra.

## Barrera de entorno (L58-2, falla cerrada)

Con el simulador el agente puede hablar con backends HTTPS reales que **no**
sean producción. El backend se identifica con su `ENVIRONMENT_ID` en la
respuesta 200 del heartbeat (`environmentId`, contrato pedido abajo). El agente
reporta inventario, procesa intentos (claim, start, renew, recibos) y consulta
resoluciones de ese perfil **solo** mientras el último heartbeat `online` nombró
un entorno de la lista. En cualquier otro caso el perfil solo envía heartbeats:

- heartbeat sin `environmentId` (la API `0b87754` todavía no lo envía) o con
  `null`: entorno desconocido, cerrado;
- entorno fuera de la lista (comparación exacta, distingue mayúsculas): cerrado;
- heartbeat fallido (`offline`, 503, corte): el entorno vuelve a desconocido;
- cambio de entorno entre heartbeats: se cierra en ese mismo ciclo (bindings
  descartados, ningún recibo pendiente se reenvía, ninguna consulta).

Almacén por defecto (D9, T9c): `windows-store.cached()`. Lee cada perfil una
vez y luego lo sirve de memoria (el agente es el único que lo escribe); una
escritura fallida o un rechazo lo descartan y el ciclo siguiente vuelve a leer;
un reinicio empieza vacío. La entrega (`<perfil>.inbox`) solo se pide a
PowerShell si Node ve el archivo en la carpeta del agente (la carpeta sale de la
operación `journal`); con `ENOENT` no se lanza nada, ante cualquier otra duda
decide PowerShell con todas sus comprobaciones. Con la reserva de secuencia por
bloques, un ciclo normal en línea no lanza ningún `powershell.exe` (antes 3,
~4,4 s por ciclo en Windows PowerShell 5.1). `profile-store.ps1` sigue yendo
por `-EncodedCommand`, sin las líneas de comentario ni la sangría (~21 900
caracteres en vez de ~28 000; límite de Windows 32 767; una prueba falla sobre
25 000). No se pasa a `-File`: dependería de la directiva de ejecución
(`-ExecutionPolicy Bypass` no vale contra una directiva de grupo), que no rige
para `-EncodedCommand`.

La reserva de secuencia se hace antes de cualquier solicitud del ciclo, así que
el primer inventario de un proceso sale en el segundo ciclo (unos 10 s), una vez
conocido el entorno. Cada cambio de estado de la barrera se registra una vez:
`environment.gate` con `reason` `allowed` (info), `unknown` o `notAllowed`
(warn) y `environment` (el `ENVIRONMENT_ID` informado).

`createAgent` solo acepta el camino real con un diario abierto por
`openJournal`, el simulador de `createSimulator`, la lista de entornos y un
almacén que no sea el sintético; si falta algo lanza `TypeError` «El agente real
requiere diario, simulador y entornos permitidos.». El camino de pruebas
(`simulationStore`, transportes de prueba, orígenes `.test`/`.invalid`/locales)
no cambia y no tiene barrera.

El simulador del camino real informa una impresora `sim:1` con serie
`SIM-<8 primeros caracteres de la instalación del diario>`, para que varias PC
en un mismo backend de prueba no compartan serie.

### Contrato de API necesario

Heartbeat `POST /api/print-agents/heartbeat`, respuesta 200:

```json
{ "sessionGeneration": 1, "lastHeartbeatAt": "2026-12-19T12:00:00.000Z", "environmentId": "staging" }
```

`environmentId`: `string | null`, el mismo valor que capacidades
(`(ENVIRONMENT_ID || '').trim() || null`), siempre presente desde esa versión.
El agente acepta exactamente esas tres claves (o las dos de antes, como entorno
desconocido); un `environmentId` que no sea texto de hasta 128 caracteres o
`null`, o cualquier otra clave, es un heartbeat malformado (`offline`). Hasta que
la API lo envíe, la barrera queda cerrada: nunca abierta.

## Diario y clave

- Directorio: `%ProgramData%\TrazamarAgent\journal`. La operación `journal` de
  `profile-store.ps1` (mismas comprobaciones `Assert-Service`, ruta y ACL del
  directorio `TrazamarAgent` que el resto) lo crea si falta, dentro del
  directorio protegido, y devuelve `{ directory, key }`.
- Clave: 32 bytes aleatorios sellados con DPAPI (CurrentUser de la cuenta del
  servicio, entropía `TrazamarAgent:journal`) en
  `%ProgramData%\TrazamarAgent\journal.dpapi`. Nunca queda en claro en disco;
  viaja por la salida estándar de PowerShell al proceso y Node pone a cero su
  copia tras abrir el diario.
- `openJournal({ configured: true })` levanta la regla «directamente bajo
  `os.tmpdir()`» solo para ese directorio. En Windows exige que la sonda de ACL
  (`aclProbe`, `Assert-InstallPath` de `profile-store.ps1`) devuelva `true`
  justo antes de abrir: sin enlaces ni reparse points, propietario SYSTEM,
  Administradores o TrustedInstaller y nadie más con escritura, borrado o cambio
  de permisos. Si no, «Diario simulado inválido.» y no se toca el directorio.
  JD-A-106: solo el veredicto de la guarda (salida 4) cuenta como inseguro
  (`STORE_UNSAFE`); si PowerShell no arranca, no responde en 8 s o falla de otro
  modo, o falta la guarda, la sonda no pudo comprobar (`STORE_UNCHECKED`). En
  POSIX siguen las reglas de siempre (propietario el proceso, sin permisos de
  grupo ni otros).
- El instalador crea `%ProgramData%\TrazamarAgent` (SYSTEM y Administradores,
  sin herencia) en instalación nueva y en actualización si falta, y nunca toca
  una existente (ver [AG-01](agent-profiles.md#custodia-y-recuperación)). Con
  una cuenta de servicio distinta de LocalSystem la sonda rechaza el diario: el
  agente no arranca (falla cerrada).

## Plazos

- HTTP: 5 s por solicitud, sin redirecciones.
- `sendRaw`: se aborta a los 10 s (`AbortSignal` al adaptador) y se abandona a
  los 11 s, dentro del drenaje de 15 s de `stop()`. Ver
  [AG03](agent-journal.md#procesamiento).

## Hilo del agente (T8b)

`src/index.js` crea `createRunner({ config, logger })` de `src/agent/runner.js`
y llama a `start()` después de que el servidor escucha y la lectura serial
arrancó; en el cierre, `await stop()` antes del cierre de siempre. Nada más
cambia en el servicio y la lectura de la balanza no se toca (D01).

- `start()` sin bloque o sin `enabled: true` registra `[agente] … desactivado`
  y no crea el hilo; con un bloque inválido registra la clave (aviso) y tampoco.
- El hilo (`src/agent/worker.js`) llama a `createRuntime` con el bloque y
  `toPort(parentPort)`: abrir el diario (PowerShell, DPAPI y sonda de ACL), el
  almacén, los commits y los intentos corren ahí, nunca en el hilo de la
  balanza.
- Si la creación falla (`[agente] agent.failed reason=<motivo>`: `folderMissing`
  falta `%ProgramData%\TrazamarAgent`, `folderUnsafe` esa carpeta o su
  `journal` no tienen los permisos seguros, `folderUnchecked` no se pudieron
  comprobar esos permisos (también `profile-store.ps1` salida 5: una excepción
  que no es un veredicto de la guarda), `journalBusy` otro dueño vivo, proceso o hilo, tiene
  el diario abierto (un dueño muerto nunca da este motivo), `create` cualquier
  otra causa) o el hilo
  termina solo, se registra (nunca el texto del error) y se vuelve a crear a
  los 5 s, duplicando la espera hasta 5 min; un hilo que funcionó al menos 60 s
  empieza otra vez en 5 s.
- `stop()` pide al hilo `await agent.stop()` (drena hasta 15 s) y
  `agent.close()`, y lo corta a los 18 s. El servicio sale solo a los 19,5 s y
  NSSM espera 20 s (`AppStopMethod*`, instalación nueva y actualización). Una
  parada que no drena es una parada no limpia: más resoluciones humanas, nunca
  un duplicado. Al apagar Windows el sistema puede cortar antes.

## Logs hacia el hilo principal

`toPort(port)` de `src/agent/log.js` es el `logger` del hilo: cada evento sale
como `port.postMessage({ type: 'agent.log', entry })`. `entry` es
`{ level, event, ...campos }` con `level` `debug`, `info`, `warn` o `error`, `event` de
la forma `grupo.nombre` y solo los campos permitidos (números, booleanos o
identificadores de hasta 40 caracteres): se clona y serializa a JSON sin
pérdida, y nunca lleva ZPL, credenciales, tokens ni códigos de vínculo. El
hilo principal lo vuelve a filtrar con `createLog` y lo escribe en el log del
servicio como `[agente] <evento> clave=valor …` con el mismo nivel (`debug`,
como el poll vacío `attempt.claim http=204`, solo aparece con
`logging.level: "debug"`). D5 (T9b): todas las líneas `[agente]`, también
`[WARN]` y `[ERROR]`, salen por la salida estándar, o sea `logs\service.log`
(y `logging.file` si está configurado), nunca por `logs\error.log`, que se
llena con los errores del puerto serie; las líneas de la balanza no cambian.
D7: el texto de esas líneas es solo ASCII (sin acentos). Por qué el agente no trabaja: la última línea
`[agente] agent.state env=<perfil> status=<estado> reason=<motivo>` (se repite
cada hora mientras no cambie; motivos en
[agent-journal.md](agent-journal.md)), p. ej. `status=offline
reason=unreachable` con el backend caído o `status=blocked reason=store
errorCode=STORE_EMPTY_OUTPUT`.

## Certificados

`fetch` de Node usa su propio almacén de CA, no el de Windows. Un backend de
prueba con CA propia necesita `NODE_EXTRA_CA_CERTS` en el entorno del servicio
(`nssm set BalanzaService AppEnvironmentExtra NODE_EXTRA_CA_CERTS=<ruta .pem>`,
a mano; el instalador no lo configura).
