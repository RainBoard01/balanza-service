# Configuración del agente (T8a)

Camino real del agente: `createRuntime({ config, env, logger })` de
`src/agent/runtime.js`. Usa el almacén de Windows (`windows-store.js` /
`profile-store.ps1`), el diario en `%ProgramData%\TrazamarAgent\journal` con su
clave sellada por DPAPI, el adaptador **simulador** y `fetch` de Node (HTTPS
real) hacia los backends configurados. T8b lo ejecuta en un `worker_thread`
dentro de BalanzaService; hasta entonces nada lo arranca. Tras `await
agent.stop()`, llamar a `agent.close()` para liberar el diario.

## Bloque `agent`

`parseAgentConfig(raw)` de `src/agent/config.js` valida el bloque. Es estricto:
cualquier clave desconocida o valor inválido rechaza el bloque entero con
`TypeError` «Configuración del agente inválida: <clave>.» (nombra la clave,
nunca el valor). Quien lo llama (T8b) decide qué hacer sin bloque; la balanza no
depende de esto.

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
| `enabled` | booleano | `false` | Lo lee T8b para arrancar el hilo. Cualquier otro tipo es inválido. |
| `adapter` | texto | — (obligatoria) | Solo `"simulator"`. No existe adaptador físico. |
| `origins` | objeto | — (obligatoria) | Claves `production` y/o `training` (perfiles del agente, no entornos del backend), al menos una. Cada valor es un origen HTTPS canónico (`https://host[:puerto]`, sin `/` final, ruta ni credenciales). Los dos orígenes deben ser distintos. No hay restricción de dominio: puede ser un backend real. |
| `simulatorAllowedEnvironments` | lista de textos | — (obligatoria) | Hasta 16 `ENVIRONMENT_ID` de backend distintos, cada uno `^[A-Za-z0-9][\w.:-]{0,63}$`. Lista vacía: el agente solo envía heartbeats. **Nunca incluir el entorno de producción.** |

`TRAINING_PHYSICAL_ENABLED` (variable de entorno del servicio, como en la API):
solo el texto exacto `true` la activa (`trainingPhysical(env)`); cualquier otro
valor o su ausencia la deja apagada. Con el adaptador simulador ningún trabajo
llega a una impresora: la variable solo cambia la regla de reserva de serie de
la capacitación (ver [AG03](agent-journal.md#planificación-por-serie-d20)).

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
  de permisos. Si no, «Diario simulado inválido.» y no se toca el directorio. En
  POSIX siguen las reglas de siempre (propietario el proceso, sin permisos de
  grupo ni otros).
- El instalador (T8b) debe crear `%ProgramData%\TrazamarAgent` con DACL
  protegida (ver [AG-01](agent-profiles.md#custodia-y-recuperación)).

## Plazos

- HTTP: 5 s por solicitud, sin redirecciones.
- `sendRaw`: se aborta a los 10 s (`AbortSignal` al adaptador) y se abandona a
  los 11 s, dentro del drenaje de 15 s de `stop()`. Ver
  [AG03](agent-journal.md#procesamiento).

## Logs hacia el hilo principal

`toPort(port)` de `src/agent/log.js` es el `logger` para T8b: cada evento sale
como `port.postMessage({ type: 'agent.log', entry })`. `entry` es
`{ level, event, ...campos }` con `level` `info`, `warn` o `error`, `event` de
la forma `grupo.nombre` y solo los campos permitidos (números, booleanos o
identificadores de hasta 40 caracteres): se clona y serializa a JSON sin
pérdida, y nunca lleva ZPL, credenciales, tokens ni códigos de vínculo.

## Certificados

`fetch` de Node usa su propio almacén de CA, no el de Windows. Un backend de
prueba con CA propia necesita `NODE_EXTRA_CA_CERTS` en el servicio (T8b).
