# AG-01 · Perfiles REST del servicio

Módulo aislado, aún **sin activar**. No modifica el arranque, el instalador, el puerto serie ni Browser Print. No abre listeners ni ejecuta impresión. Desde la raíz de `balanza-service`, con Node 20 y sin credenciales ni hardware:

```sh
node --test tests/agent-profiles.test.js
npm run test-parser
```

Las pruebas usan un directorio temporal por caso, UUID y códigos sintéticos y respuestas Fetch simuladas. El almacén en claro de prueba no es una opción de configuración del servicio. No verifican TLS real, Strapi, Windows, DPAPI ni una actualización. El segundo comando ejercita el parser previo.

## Integración pendiente en el servicio (AG-04)

Crear una sola instancia `createAgent({ origins: { production, training } })` desde `src/agent`, exclusivamente en el servicio. Los valores proceden de configuración administrativa protegida; son orígenes HTTPS canónicos diferentes, sin `/` final ni ruta, por ejemplo `https://training.example.invalid`. Omitir perfiles no configurados. Nunca obtener la URL de un código. No usar opciones de inyección de pruebas en producción. No desactivar TLS ni activar trazas de cuerpos, cabeceras, pipes o secretos.

`start()` programa cada 10 s e inicia el primer `tick()`; cada llamada devuelve una promesa de estados por entorno. Las solicitudes de un perfil no se solapan ni esperan al otro para avanzar. Plazo HTTP 5 s, sin redirecciones ni URL alternativa. `stop()` cancela los siguientes ciclos; el actual puede terminar. Coordinar el cierre y la exclusión de procesos en AG-04. El estado `online` prueba solo el heartbeat de esa sesión; no habilita impresión. Socket.IO después de BE-06. La balanza no debe esperar a este módulo ni depender de él.

## Custodia y recuperación

- Precondición para Windows PowerShell 5.1: NSSM `BalanzaService` en sesión 0, Node como hijo directo, misma cuenta y perfil cargado para DPAPI. Deben estar disponibles CIM local y la consulta del propietario de los procesos. El diagnóstico interactivo nunca debe iniciar el módulo. El helper comprueba ascendencia e identidad antes de acceder a los archivos y no recibe secretos por argumentos.
- Provisionar previamente `%ProgramData%\TrazamarAgent` en disco local bajo `X:\ProgramData`, sin enlaces, con DACL protegida y heredable a archivos. Propietario y permisos limitados a SYSTEM, Administradores locales y SID real del servicio. Proteger igualmente binarios, script y configuración. No cambiar la cuenta al actualizar. Preservar `installation.uuid` y `production.dpapi` / `training.dpapi` (CurrentUser con entropía por entorno). No copiar perfiles entre cuentas o equipos.
- `unlinked`: sin sesión. El futuro helper administrativo debe publicar atómicamente, en el mismo directorio protegido, `production.inbox` o `training.inbox`: JSON con `origin` exacto y `code` de ocho dígitos **como texto**. No sobrescribir una entrega pendiente. No pasar por el instalador, línea de comandos, historial ni logs. Solo el servicio consume y elimina la entrada antes del POST. Depositar una entrada nueva solicita explícitamente reemplazar la sesión previa: revocarla primero en el backend correspondiente.
- `relink`: rechazo de sesión, generación incompatible o registro sin credencial confirmada. Se guarda una marca antes del canje. Si se pierde la respuesta, falla la persistencia o hay un corte, no se repite el canje. Verificar y revocar el registro activo en ese backend, conservar UUID, solicitar otro código y volver a entregar. Si se interrumpe antes de guardar la marca puede quedar `unlinked`; seguir la misma recuperación. No recuperar secretos de copias de logs.
- `offline`: fallo transitorio de heartbeat (incluidos cortes, 429 y 503). Solo ese perfil espera antes de usar la misma sesión. La espera base es de 20, 40, 80 y luego 160 s, más una variación aleatoria de hasta el 50 % (máximo total 240 s). Se reintenta en el primer ciclo tras vencer la espera, sin temporizadores adicionales ni repetir el registro. Un heartbeat válido restablece la cadencia normal. `blocked`: comprobar origen, identidad, ACL, DPAPI, archivos y cuenta antes de reiniciar. No regenerar UUID para eludir errores. Si se perdió definitivamente la identidad, revocar los registros anteriores antes de provisionar otra instalación.
- Antes de cada heartbeat, el servicio sustituye la sesión en disco por una marca sin token, solo para ese perfil. Si no puede escribirla, no envía la solicitud. Tras un éxito o fallo transitorio restaura la credencial; ante 401, 403, 409 o generación incompatible conserva la marca y exige volver a vincular. Esto implica dos escrituras por ciclo normal. Una caída entre ambas o un fallo al restaurar puede exigir un vínculo nuevo incluso si la credencial seguía vigente. Seguir el procedimiento de `relink`; nunca se repite el registro automáticamente.

Pendiente con autorización: probar DACL permisiva, enlaces, ejecución interactiva, cuenta distinta, reinicio sin sesión, tiempos del helper y actualización preservando cuenta y configuración de balanza. No desplegar con el instalador actual. Para descartar este cambio aislado basta retirar `src/agent/`, la prueba y este documento; no tocar datos de estación.
