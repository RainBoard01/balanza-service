# Soporte del instalador de Balanza Service (una página)

Para quien atiende una estación. Detalle técnico: `docs/installer-upgrade.md`. Todo lo que sigue lo hace un **administrador** del equipo; los operarios usan cuentas estándar.

**Antes de empezar.** Anota el código y la última línea `LC<código> …` que mostró el instalador. Revisa `%ProgramData%\BalanzaService-backup\intent.txt` si existe: línea 1 = id (`<guid>`), línea 2 = carpeta, línea 4 = fase (`pending`, `healthy` o `committed`). No borres nada de `%ProgramData%\BalanzaService-backup`.

## Código 35: la carpeta está en uso

No se cambió nada y el servicio sigue en ejecución.

1. Cierra el Explorador de archivos, los símbolos del sistema (`cmd`, PowerShell) y los editores abiertos dentro de `C:\BalanzaService` en **todas** las sesiones del equipo.
2. Si no sabes qué la usa, reinicia el equipo.
3. Vuelve a ejecutar el instalador. Si se repite el 35 tras reiniciar, otro programa (antivirus, respaldo) tiene la carpeta abierta: escala el caso.

## Código 42: no se pudo deshacer y el inicio quedó deshabilitado

El servicio **sigue en ejecución**, pero no arrancará tras un reinicio (inicio `Disabled`). No reinicies el equipo hasta terminar.

1. Abre una consola como administrador y anota qué hay: `dir C:\BalanzaService*` (verás `C:\BalanzaService`, `C:\BalanzaService.old-<guid>` y quizá `C:\BalanzaService.new-<guid>`).
2. La instalación original es la `.old-<guid>` cuyo `<guid>` coincide con la línea 1 de `intent.txt`. No entres ni borres ninguna carpeta todavía.
3. Detén el servicio: `sc stop BalanzaService`.
4. Si `C:\BalanzaService` no es la original, renómbrala a un lado (por ejemplo `ren C:\BalanzaService BalanzaService.revisar`) y cierra lo que la tenga abierta (punto 1 del código 35).
5. Vuelve a ejecutar el instalador: deshace la migración pendiente desde `intent.txt`, reactiva el inicio y migra de nuevo.

## Código 44: igual que 42, pero el inicio NO se pudo deshabilitar

El servicio corre desde una carpeta no verificada. **Actúa de inmediato:**

1. `sc stop BalanzaService`
2. `sc config BalanzaService start= disabled` (o en `services.msc`: Tipo de inicio «Deshabilitado»).
3. Sigue los pasos 1, 2, 4 y 5 del código 42.

## Borrar una carpeta `.old-<guid>` sin riesgo

El instalador nunca la borra: guarda la instalación anterior (con permisos inseguros) y los logs viejos.

1. Confirma que la actualización funciona: el servicio está en ejecución y la balanza lee peso en la aplicación.
2. Confirma que no se necesita para deshacer: `intent.txt` no existe, o su línea 4 es `committed`, o su línea 1 **no** es ese `<guid>`. Si dice `pending` o `healthy` con ese `<guid>`, **no la borres**: ejecuta antes el instalador otra vez.
3. Reinicia el equipo (ningún proceso debe tener archivos abiertos en ella).
4. Busca enlaces dentro: `dir /AL /S "C:\BalanzaService.old-<guid>"`. Por cada `<JUNCTION>` o `<SYMLINKD>` que aparezca, quita solo el enlace con `rmdir "<ruta del enlace>"` (sin `/S`). Por cada `<SYMLINK>` (archivo), `del "<ruta del enlace>"`. Repite el `dir /AL /S` hasta que no muestre nada.
5. Borra la carpeta: `rmdir /S /Q "C:\BalanzaService.old-<guid>"`. Nunca uses `Remove-Item -Recurse` de PowerShell 5.1 (puede seguir junctions).
6. Una carpeta `.new-<guid>` no es nuestra: revísala antes de borrarla con el mismo procedimiento.

## «Configurar» y «Reiniciar Servicio»

Los dos accesos directos piden permiso de administrador (UAC): un administrador escribe su clave en la ventana de Windows.

- «No se obtuvo el permiso de administrador…» (código 3): se canceló la ventana o la cuenta no es de administrador. No se hizo nada.
- «service-lifecycle.ps1 no coincide con el original instalado…» (código 2): el ayudante no coincide con `lanzador-manifiesto.txt` (archivo cambiado, o actualización revertida con los códigos 29, 30 o 40). No lo ejecutes a mano: reinstala Balanza Service.
- «No se pudo reiniciar BalanzaService (código N)»: N es un código del instalador; 20 o 21 indican una carpeta que dejó de ser segura (reinstala).
- Después de editar `config.json` con «Configurar», usa «Reiniciar Servicio» para aplicar los cambios.

## Agente de impresión (T8b)

- **Detener tarda hasta 20 s.** NSSM espera 20 s tras Ctrl+C (`AppStopMethodConsole`, `AppStopMethodWindow` y `AppStopMethodThreads` = 20000, en instalación nueva y en actualización) para que el agente termine lo que está enviando; el servicio sale solo a los 19,5 s. Con el agente apagado se detiene como antes.
- **`%ProgramData%\TrazamarAgent`** guarda las credenciales y el diario del agente. El instalador la crea si falta (SYSTEM y Administradores, sin herencia, nada para Usuarios) y nunca toca una que ya existe; **se conserva al desinstalar**. Si `logs\service.log` muestra `[agente] agent.failed reason=folderMissing`, falta la carpeta: vuelve a ejecutar el instalador (y vincula de nuevo si se perdió). Con `reason=folderUnsafe` la carpeta (o su `journal`) no tiene los permisos seguros, por ejemplo porque la creó otra cuenta: renómbrala y vuelve a ejecutar el instalador (solo con este motivo). Con `reason=folderUnchecked` no se pudieron comprobar los permisos (PowerShell no arrancó, no respondió a tiempo o no pudo leer los permisos): **no renombres ni borres nada**; el agente reintenta solo (5 s, luego cada vez más espaciado hasta 5 min); si se repite, usa «Reiniciar Servicio» o reinicia el equipo. Con `reason=journalBusy` otro proceso o hilo vivo tiene abierto el diario (por ejemplo una segunda copia de BalanzaService o `node` con la misma carpeta): **no borres ni renombres nada en `journal`**; cierra esa otra copia o reinicia el equipo y el agente lo retoma solo (un hilo o proceso que ya murió nunca lo deja ocupado). `reason=create` es otra causa (revisa las líneas `[agente]` anteriores). Borrarla obliga a vincular de nuevo; al retirar el equipo, revoca el agente en Trazamar y bórrala a mano.
- **«Vincular agente de impresion»** (pide permiso de administrador, como Configurar): elige el perfil (1 producción, 2 capacitación) y escribe el código de 8 dígitos de Trazamar (no se muestra ni queda en registros). Lo deja en `production.inbox` o `training.inbox` dentro de esa carpeta y reinicia el servicio. Antes, activa el agente con Configurar (`agent.enabled`, ver `docs/agent-config.md`).
  - Código 50: cancelado o el código no tiene 8 dígitos. Código 51: agente sin activar o sin dirección para ese perfil.
  - Código 52: ya hay un código pendiente; con el servicio en marcha se usa en unos 10 s. Si quedó uno viejo (servicio detenido), bórralo a mano y repite.
  - Código 53: falta la carpeta protegida o no es segura (reinstala). Código 54: no se pudo guardar. Otro número: el del reinicio (ver arriba).
  - Si el perfil ya tiene una sesión guardada, pide escribir `SI` tras revocarla en Trazamar (Agentes); si no, código 55 y no se entrega nada.
  - Tras reiniciar espera hasta 60 s la respuesta real del agente (`<perfil>.link-result`): 0 vinculado; 56 código mal escrito o vencido; 57 la PC sigue vinculada en ese Trazamar (revócala allí y pide otro código); 58 quedan trabajos sin resolver del servidor anterior del perfil; 59 el agente no respondió en 60 s (revisa las líneas `[agente]` de `logs\service.log`). El código entregado ya se usó en 60 (servidor inalcanzable), 61 (error del servidor o demasiados intentos), 62 (el agente no pudo guardar; si Trazamar ya muestra la PC, revócala allí) y 63 (no coincide con la dirección del perfil): corrige la causa y entrega uno nuevo (o el mismo si no venció). Salvo 0 y 62 la estación sigue exactamente como estaba, también al cambiar de servidor.
- **Cambiar el servidor de un perfil** (`agent.origins` con Configurar): el perfil queda `reason=originChanged` hasta vincularlo con un código del servidor nuevo. Antes de cambiarlo resuelve en el Trazamar anterior los trabajos inciertos de esta PC; si no, Vincular da 58 y hay que volver al servidor anterior un momento. Si la PC ya está vinculada en el Trazamar de destino (por ejemplo al pasar el origen de capacitación a producción), revócala allí antes de pedir el código (si no, 57). Solo un vínculo exitoso cambia algo: el perfil viejo se archiva (`<perfil>.dpapi.archived-<fecha>`), nunca se borra. Detalle: `docs/agent-config.md`.
