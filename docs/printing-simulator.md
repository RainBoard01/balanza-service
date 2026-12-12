# POC-01: simulación verificada, decisión física pendiente

**Solo simulación.** No se seleccionó ni habilitó un adaptador real. El servicio de balanza no carga el módulo. Ni `accepted` ni una prueba verde confirman que salió una etiqueta.

## Alcance de T2: módulo de impresión, no cambio de balanza

Fuentes en `trazamar-device-agent-specs/`:

- `02-architecture/architecture-decisions.md`, D01: «Solo ampliar servicio para impresión; balanza intacta».
- `AGENTS.md`: «No realizar cambios en balanza salvo wiring mínimo de ciclo de vida del proceso; verificar regresión. Mantener Browser Print local sin cambios funcionales.»
- `IMPLEMENTATION_PROMPT.md`: «Si no hay hardware disponible, implementa mocks y marca la POC como bloqueante para habilitación física.»

El repositorio Node.js aloja el servicio y el nuevo módulo de impresión. Solo la prueba importa `src/printing/simulator.js`. El simulador no modifica el lector serie ni el parser, y T2 ni siquiera añade conexiones al ciclo de vida de `src/index.js`. Implementar el contrato en memoria no elige un transporte para Windows.

`PROJECT_STATUS.md`, decisión aprobada:

> Para no detener el desarrollo por la incertidumbre del hardware, el agente usará un adaptador reemplazable con `discover()`, `getStatus(nativeId)`, `sendRaw(nativeId, bytes)` y `close()` asíncronos.

> POC-01 sigue abierto: se requiere evidencia en Windows con hardware real y una decisión documentada para elegir y habilitar el adaptador. Esta decisión no autoriza pruebas físicas, impresión real, despliegue ni uso en producción.

### Evidencia frente a `v1.1.0`

Desde la raíz de `balanza-service`:

```sh
git diff --exit-code --no-renames --diff-filter=a v1.1.0 --
git diff --name-status v1.1.0 --
git grep -n 'printing/simulator' -- src tests
```

En T2, el primer comando excluyó altas y terminó con código 0 sin salida: ningún archivo existente cambió. El segundo mostró solo tres altas (módulo, prueba y esta guía). La única coincidencia del tercero fue `tests/printing-simulator.test.js:4`. La comparación cubre archivos bajo seguimiento, no demuestra el comportamiento del servicio en Windows ni la convivencia con hardware real.

## Reproducir sin hardware

Desde la raíz de `balanza-service`, con Node.js 18 o posterior y sin instalar dependencias:

```sh
node --test tests/printing-simulator.test.js
node scripts/test-parser.js
```

Resultado observado con Node.js 24.11.1: 9 pruebas del simulador aprobadas. El segundo comando muestra la referencia del parser de balanza; no prueba el puerto serie.

`createSimulator({ faults: ['timeout', 'preSend'] })` en `src/printing/simulator.js` crea una instancia aislada. Cada llamada explícita a `sendRaw(nativeId, bytes)` con destino listo consume, en orden, un fallo. En este ejemplo los resultados son `unknown`, `definitelyNotSent` y, agotada la lista, `accepted`. Usar intentos sintéticos independientes, no reenviar un trabajo incierto.

## Matriz automatizada

| Condición simulada | Observación o resultado | Código / acción |
|---|---|---|
| `discover()` y `getStatus('sim:1')` | ZT411 simulada, serie ficticia `SIM-001`, `ready` | No demuestra identidad física |
| `setConnected(false)` | Inventario vacío, `offline`, `definitelyNotSent` | `PRINTER_OFFLINE`; esperar reconexión con `true` |
| ID ajeno | Estado `unknown`, envío bloqueado antes del transporte | `PRINTER_OFFLINE`; no redirigir |
| `setMediaReady(false)` | `error`, `definitelyNotSent` | `MEDIA_NOT_READY`; esperar papel |
| Sin fallo | `accepted` | Aceptación simulada, sin confirmación física |
| `preSend` | `definitelyNotSent` | `TRANSPORT_PRE_SEND`; no se inició el envío |
| `timeout` durante E/S | `unknown` | `TRANSPORT_UNKNOWN` |
| `partial` | `unknown` | `PARTIAL_SEND` |
| `ackLost` | `unknown` | `ACK_LOST` |
| `close()` repetido | Cierre idempotente | Operaciones posteriores rechazan con `ADAPTER_CLOSED` |

El contrato asíncrono recibe `Buffer` o `Uint8Array` no vacío. La evidencia contiene solo `simulated`, `byteCount` y `sha256` de la entrada completa, no los bytes transferidos. No se conserva ni registra el contenido. No hay reintentos automáticos. Ante `unknown`, revisar la salida antes de cualquier reimpresión; recuperar un ACK durable no implica reenviar bytes.

## Matriz física Windows: todas las filas pendientes

Requiere autorización previa del operador y etiquetas sintéticas. No ejecutar como parte de estas pruebas.

| Prueba pendiente | Evidencia requerida para ZT411 y auxiliar |
|---|---|
| Inventario y detección | Versiones, cuenta del servicio, detección desde React y Node, serie y estado reales frente a cola instalada |
| Browser Print sin navegador | API soportada, licencia, autorización, certificados y TLS sin desactivar controles |
| Envío benigno | Comparar bytes, codificación, cantidad y salida física |
| Ciclo de Windows | Bloqueo, cierre de sesión, reinicio sin sesión y suspensión/reanudación |
| Identidad USB | Comparar serie al mover entre equipos, reinstalar driver y reiniciar; asociación manual si es ambigua |
| Fallos y recuperación | Cable desconectado, sin papel, apagado durante envío, timeout y pérdida de ACK; descartar duplicados |
| Concurrencia | Acceso local/remoto y dos entornos; comprobar que balanza y flujo local no se degradan |
| Alternativa si falla Browser Print | Repetir matriz con Windows RAW, validar driver, cola y bytes |

Registrar por prueba equipo, modelo, driver, versión, cuenta, fecha, resultado, logs sanitizados y evidencia física. POC-01 sigue abierta hasta verificar envío, recuperación, identidad y clasificación conservadora, y documentar la elección en un ADR. Si no funciona sin sesión, solicitar aprobación del requisito operativo. Esta matriz no autoriza impresión, despliegue ni producción.
