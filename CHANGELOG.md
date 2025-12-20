# Changelog - Balanza Service

## [1.0.3] - 2025-12-19

### ✨ Mejoras de UX - Detección de Estados de Conexión

#### Problema Resuelto
Anteriormente, cuando la balanza se apagaba o el cable se desconectaba, el servicio no notificaba visualmente al usuario. El último peso quedaba "congelado" en pantalla y solo se mostraban errores en los logs.

#### Nueva Funcionalidad

**Estados Detectados:**

1. **🟢 Conectado con Datos** 
   - Cable conectado + Balanza encendida + Datos fluyendo
   - Display verde, valores actualizándose normalmente

2. **🟡 Conectado sin Datos**
   - Cable conectado + Balanza apagada/sin respuesta
   - Display amarillo con mensaje "⚠️ Balanza apagada o sin respuesta"
   - Se detecta después de 3 segundos sin recibir datos

3. **🔴 Cable Desconectado**
   - Puerto serial cerrado o cable físicamente desconectado
   - Display rojo con mensaje "❌ Cable Desconectado"

4. **🔄 Reconectando**
   - Intento automático de reconexión cada 5 segundos

#### Cambios Técnicos

**`src/serial-reader.js`:**
- ✅ Agregado monitoreo de timeout de datos (3 segundos)
- ✅ Nuevo evento `no_data` cuando no llegan datos
- ✅ Métodos: `startDataTimeout()`, `resetDataTimeout()`, `clearDataTimeout()`
- ✅ Tracking de `lastDataReceived` timestamp

**`src/index.js`:**
- ✅ Nuevo campo `hasData` en `connectionStatus`
- ✅ Heartbeat de estado cada 1 segundo (`connection_status`)
- ✅ Función `startStatusHeartbeat()` para actualizaciones periódicas
- ✅ Manejo del evento `no_data` del serial reader
- ✅ Actualización automática cuando vuelven a llegar datos

**`build/config-wizard.html`:**
- ✅ Nuevo manejo del mensaje `connection_status`
- ✅ Función `updateConnectionStatus()` para feedback visual
- ✅ Estados visuales diferenciados por color:
  - Verde: Todo OK
  - Amarillo: Sin datos (balanza apagada)
  - Rojo: Cable desconectado

**`scripts/test-config-wizard.js`:**
- ✅ Simulación del heartbeat de estado cada 1 segundo
- ✅ Envío del mensaje `connection_status` en el test

#### Experiencia del Usuario

**Antes:**
```
Usuario apaga la balanza → Pantalla se queda en "0.000 kg"
Usuario no sabe si el servicio está funcionando
Solo logs en consola muestran el problema
```

**Ahora:**
```
Usuario apaga la balanza → Después de 3s:
  ✅ Display cambia a amarillo
  ✅ Mensaje: "⚠️ Balanza apagada o sin respuesta"
  ✅ Log visible: "No se reciben datos"
  ✅ Actualización cada 1 segundo del estado

Usuario desconecta cable → Inmediatamente:
  ✅ Display cambia a rojo
  ✅ Mensaje: "❌ Cable Desconectado"
  ✅ Log visible: "CABLE DESCONECTADO - Verificar conexión"
  ✅ Intento de reconexión automático cada 5s
```

#### Estándares de la Industria

- **Timeout de datos:** 3 segundos (configurable en `serial-reader.js`)
- **Heartbeat de estado:** 1 segundo (estándar para aplicaciones en tiempo real)
- **Reconexión automática:** 5 segundos (balance entre responsividad y carga)

#### Configuración

Los intervalos son ajustables en el código:

```javascript
// serial-reader.js
this.dataTimeoutInterval = 3000; // 3 segundos sin datos

// index.js - startStatusHeartbeat()
}, 1000); // Heartbeat cada 1 segundo

// serial-reader.js
this.reconnectInterval = 5000; // Reconexión cada 5 segundos
```

## [1.0.2] - 2025-12-19

### 🔧 Mejoras de Configuración

- ✅ Eliminada configuración manual de unidad
- ✅ La unidad ahora se detecta automáticamente del stream
- ✅ Documentación actualizada sobre detección de unidades

## [1.0.1] - 2025-12-19

### 🎯 Parser Mejorado

- ✅ Soporte para códigos de estado: ST, US, OL, UL
- ✅ Soporte para tipos de peso: GS, NT, TR
- ✅ Unidades adicionales: T, TON, MG, GR
- ✅ Panel de debugging completo en config wizard
- ✅ Tabla de referencias integrada
- ✅ Datos raw y parseados visibles

## [1.0.0] - 2025-12-18

### 🚀 Release Inicial

- ✅ Lectura de puerto serial
- ✅ WebSocket como protocolo principal
- ✅ HTTP para diagnóstico
- ✅ Heartbeat y reconexión automática
- ✅ Config wizard visual
- ✅ Instalador para Windows

