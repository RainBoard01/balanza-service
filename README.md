# Balanza Service

Servicio de Windows para lectura de balanza por puerto serial (COM) y exposición de datos vía **WebSocket** (principal) y HTTP (diagnóstico).

## Características

-  ✅ Lee el puerto serial COM (compatible con drivers Moxa, FTDI, etc.)
-  ✅ **WebSocket** como protocolo principal de comunicación
-  ✅ Heartbeat automático para detectar desconexiones
-  ✅ Reconexión automática si se pierde la conexión
-  ✅ Se instala como servicio de Windows con inicio automático
-  ✅ Instalador profesional (.exe) con todo incluido
-  ✅ No requiere Node.js instalado en el sistema destino

## Instalación (Usuario Final)

### Opción 1: Instalador

1. Descargar `BalanzaService-Setup-1.0.1.exe`
2. Ejecutar como **Administrador**
3. Seguir el wizard de instalación
4. El servicio se iniciará automáticamente

### Opción 2: Manual (Desarrollo)

```cmd
cd balanza-service
npm install
npm start
```

## Uso (WebSocket)

El servicio expone un **WebSocket** en `ws://127.0.0.1:3333` para comunicación en tiempo real.

### Mensajes del Servidor

```javascript
// Bienvenida (al conectar)
{ "type": "welcome", "data": { "service": "Balanza Service", "version": "1.0.0" } }

// Estado de la conexión con la balanza
{ "type": "status", "data": { "connected": true, "port": "COM1", "baudRate": 9600, "error": null } }

// Peso actualizado (cada lectura)
{
  "type": "weight",
  "data": {
    "value": 12.345,
    "unit": "kg",
    "stable": true,
    "valid": true,
    "status": "ST",
    "statusInfo": { "name": "Stable", "description": "Peso OK, estable" },
    "type": "GS",
    "typeInfo": { "name": "Gross", "description": "Peso bruto" },
    "timestamp": "..."
  }
}

// Evento de balanza (al presionar botones físicos, ej: PRINT)
{
  "type": "scale_event",
  "data": {
    "isEvent": true,
    "name": "save",
    "raw": "save",
    "timestamp": "..."
  }
}

// Heartbeat (cada 30s)
{ "type": "ping", "data": { "timestamp": 1702999999999 } }

// Error
{ "type": "error", "data": { "message": "Puerto no disponible" } }

// Reconectando
{ "type": "reconnecting", "data": { "port": "COM1" } }

// Servicio cerrándose
{ "type": "shutdown", "data": { "message": "Servicio cerrándose" } }
```

### Mensajes del Cliente

```javascript
// Responder a ping
{ "type": "pong" }

// Solicitar estado actual
{ "type": "get_status" }

// Solicitar peso actual
{ "type": "get_weight" }

// Forzar reconexión con la balanza
{ "type": "reconnect" }
```

### Ejemplo de Integración (React)

```jsx
import { useEffect, useState, useRef, useCallback } from 'react';

function useBalanza() {
	const [peso, setPeso] = useState(null);
	const [status, setStatus] = useState({ connected: false });
	const wsRef = useRef(null);

	const connect = useCallback(() => {
		const ws = new WebSocket('ws://127.0.0.1:3333');
		wsRef.current = ws;

		ws.onmessage = event => {
			const msg = JSON.parse(event.data);

			switch (msg.type) {
				case 'weight':
					setPeso(msg.data);
					break;
				case 'scale_event':
					console.log('Evento de balanza:', msg.data.name);
					if (msg.data.name === 'save' || msg.data.name === 'print') {
						// Guardar peso actual
					}
					break;
				case 'status':
					setStatus(msg.data);
					break;
				case 'ping':
					ws.send(JSON.stringify({ type: 'pong' }));
					break;
			}
		};

		ws.onclose = () => {
			setStatus({ connected: false });
			setTimeout(connect, 3000); // Reconectar
		};
	}, []);

	useEffect(() => {
		connect();
		return () => wsRef.current?.close();
	}, [connect]);

	return { peso, status };
}

// Uso en componente
function PesoDisplay() {
	const { peso, status } = useBalanza();

	if (!status.connected) return <div>Balanza desconectada...</div>;
	if (!peso) return <div>Esperando peso...</div>;

	return (
		<div>
			<h2>
				{peso.value?.toFixed(3)} {peso.unit}
			</h2>
			{peso.stable && <span>✓ Estable</span>}
		</div>
	);
}
```

## HTTP (Solo Diagnóstico)

El servicio también expone endpoints HTTP para diagnóstico:

| Endpoint      | Descripción         |
| ------------- | ------------------- |
| `GET /health` | Estado del servicio |
| `GET /status` | Estado detallado    |
| `GET /peso`   | Peso actual         |

## Formato de Datos de Balanza

El servicio soporta múltiples formatos de datos provenientes de la balanza:

### Códigos de Estado

| Código | Significado | ¿Válido? | Descripción                        |
| ------ | ----------- | -------- | ---------------------------------- |
| `ST`   | Stable      | ✅       | Peso estable, listo para usar      |
| `US`   | Unstable    | ✅       | Peso válido pero aún moviéndose    |
| `OL`   | Overload    | ❌       | Sobrecarga, fuera de rango máximo  |
| `UL`   | Underload   | ❌       | Por debajo de rango, posible error |

### Tipos de Peso

| Código | Significado | Descripción |
| ------ | ----------- | ----------- |
| `GS`   | Gross       | Peso bruto  |
| `NT`   | Net         | Peso neto   |
| `TR`   | Tare        | Tara        |

### Unidades Soportadas

`KG`, `G`, `LB`, `OZ`, `T`, `TON`, `MG`, `GR`

**Nota importante:** La unidad se detecta **automáticamente** del stream de la balanza. No se puede ni debe configurarse manualmente, ya que cada lectura puede venir en diferentes unidades según la configuración de la balanza física.

### Formato de Stream

Formato principal: `STATUS,TYPE,VALUE UNIT`

```
ST,GS,    0.500KG   → Estable, bruto, 0.5 kg
US,NT,   12.345KG   → Inestable, neto, 12.345 kg
OL,GS,    0.000KG   → Sobrecarga detectada
UL,GS,   -0.001KG   → Underload (error de sensor)
ST,TR,    2.500KG   → Tara estable de 2.5 kg
```

El parser también soporta formatos simplificados y otras variantes.

**Ver documentación completa**: [`WEIGHT_PARSER_REFERENCE.md`](./docs/WEIGHT_PARSER_REFERENCE.md)

## Configuración

Editar `config.json`:

```json
{
	"serial": {
		"port": "COM1", // Puerto de la balanza
		"baudRate": 9600, // Velocidad
		"dataBits": 8,
		"parity": "none",
		"stopBits": 1
	},
	"server": {
		"port": 3333, // Puerto WebSocket/HTTP
		"host": "127.0.0.1"
	},
	"websocket": {
		"heartbeatInterval": 30000 // Ping cada 30s
	}
}
```

---

## Build del Instalador (Desarrollo)

### Requisitos

-  Windows 10/11
-  Node.js 18+
-  [Inno Setup 6](https://jrsoftware.org/isdl.php) (gratuito)
-  PowerShell

### Pasos

1. **Instalar dependencias**

```cmd
cd balanza-service
npm install
```

2. **Ejecutar script de build** (PowerShell como Admin)

```powershell
.\build\build-installer.ps1
```

Este script:

-  Descarga Node.js v20 portable
-  Descarga NSSM (Service Manager)
-  Copia la aplicación y dependencias
-  Prepara todo en `build/staging/`

3. **Compilar instalador con Inno Setup**

```cmd
"C:\Program Files (x86)\Inno Setup 6\ISCC.exe" build\installer.iss
```

O abrir `build/installer.iss` en Inno Setup y compilar desde la interfaz.

4. **Resultado**

El instalador se genera en:

```
dist/BalanzaService-Setup-1.0.0.exe
```

### Estructura del Instalador

```
BalanzaService-Setup-1.0.0.exe (~30MB)
├── node.exe          (Node.js portable)
├── nssm.exe          (Service Manager)
├── app/
│   ├── src/          (Código fuente)
│   ├── node_modules/ (Dependencias)
│   ├── config.json   (Configuración)
│   └── package.json
├── logs/             (Logs del servicio)
├── ver-logs.cmd
├── reiniciar-servicio.cmd
└── config-wizard.html
```

### Qué hace el instalador

1. Copia archivos a `C:\BalanzaService`
2. Registra `BalanzaService` como servicio de Windows
3. Configura inicio automático con Windows
4. Redirige logs a `logs/service.log`
5. Crea accesos directos en el menú de inicio

---

## GitHub Actions (CI/CD)

El proyecto incluye un workflow de GitHub Actions que genera automáticamente el instalador cuando se crea un release.

### Uso automático

1. Crear un nuevo Release en GitHub (ej: `v1.0.0`)
2. El workflow se ejecuta automáticamente
3. El instalador `.exe` se adjunta al release

### Uso manual

También puedes ejecutar el workflow manualmente desde la pestaña "Actions" en GitHub.

### Archivo del workflow

`.github/workflows/build-installer.yml`

El workflow:

-  Descarga Node.js portable y NSSM
-  Copia la aplicación y dependencias
-  Compila el instalador con Inno Setup
-  Sube el `.exe` como artifact y al release

---

## Administración del Servicio

### Desde CMD (como Admin)

```cmd
# Ver estado
sc query BalanzaService

# Detener
sc stop BalanzaService

# Iniciar
sc start BalanzaService

# Reiniciar
sc stop BalanzaService && timeout /t 2 && sc start BalanzaService
```

### Desde el Menú de Inicio

-  **Ver Logs**: Abre los logs del servicio
-  **Reiniciar Servicio**: Detiene e inicia el servicio
-  **Configurar**: Abre config.json para editar

---

## Solución de Problemas

### El servicio no inicia

1. Verificar que el puerto COM esté disponible (Device Manager)
2. Revisar logs en `C:\Program Files\BalanzaService\logs\`
3. Asegurar que el driver del puerto serial esté instalado

### No se reciben datos

1. Verificar la configuración del baud rate (9600 por defecto)
2. Probar con otro software de terminal (PuTTY, Tera Term)
3. Verificar el cableado de la balanza

### WebSocket no conecta

1. Verificar que el servicio esté corriendo: `sc query BalanzaService`
2. Verificar que el firewall permita conexiones locales en puerto 3333
3. Probar con: `http://127.0.0.1:3333/health`

---

## Estructura del Proyecto

```
balanza-service/
├── src/
│   ├── index.js          # Servidor WebSocket + HTTP
│   ├── serial-reader.js  # Lector del puerto serial
│   ├── weight-parser.js  # Parser de datos de balanza
│   └── logger.js         # Sistema de logging
├── build/
│   ├── build-installer.ps1  # Script de preparación
│   ├── installer.iss        # Script de Inno Setup
│   └── config-wizard.html   # Página de configuración
├── scripts/
│   ├── install-service.js   # Instalador manual (node-windows)
│   ├── uninstall-service.js
│   ├── list-ports.js
│   └── test-connection.js
├── config.json
├── package.json
└── README.md
```

## Licencia

MIT - Dipromar 2025
