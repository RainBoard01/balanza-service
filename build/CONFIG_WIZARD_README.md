# Config Wizard - Panel de Debugging

Panel visual mejorado para debugging y monitoreo del servicio de balanza.

## 🎯 Características

### Panel de Debugging Completo

-  ✅ **Estado (Status)**: ST, US, OL, UL con descripción
-  ✅ **Tipo de Peso**: GS (Bruto), NT (Neto), TR (Tara)
-  ✅ **Estabilidad**: Indicador visual de estable/inestable
-  ✅ **Validez**: Indicador de datos válidos/inválidos
-  ✅ **Datos Raw**: Visualización del stream original y objeto parseado
-  ✅ **Tabla de Referencias**: Documentación integrada de códigos

### Indicadores Visuales

-  🟢 **Verde**: Peso estable y válido (ST)
-  🟡 **Amarillo**: Peso inestable pero válido (US)
-  🔴 **Rojo**: Error - Sobrecarga (OL) o Underload (UL)

### Log Detallado

Cada lectura muestra:

```
[HH:MM:SS] [STATUS][TYPE] VALUE UNIT | Stable:true Valid:true
```

## 🧪 Probar el Config Wizard

### 1. Iniciar el servidor de prueba

```bash
npm run test-wizard
```

Esto inicia un WebSocket en `ws://127.0.0.1:3333` que simula el servicio.

### 2. Abrir el wizard

Abre en tu navegador:

```
build/config-wizard.html
```

### 3. Observar la simulación

El servidor enviará automáticamente una secuencia de pruebas que incluye:

-  ✅ Peso normal estabilizándose
-  ✅ Peso neto y tara
-  ✅ Diferentes unidades (KG, G, LB, OZ)
-  ⚠️ Error de sobrecarga (OL)
-  ⚠️ Error de underload (UL)

## 📊 Estructura de Datos Mostrada

### Peso Normal (ST,GS)

```javascript
{
  value: 0.500,
  unit: "kg",
  stable: true,
  valid: true,
  status: "ST",
  statusInfo: {
    name: "Stable",
    description: "Peso OK, estable"
  },
  type: "GS",
  typeInfo: {
    name: "Gross",
    description: "Peso bruto"
  },
  raw: "ST,GS,    0.500KG"
}
```

### Error de Sobrecarga (OL)

```javascript
{
  value: 0,
  unit: "kg",
  stable: false,
  valid: false,
  status: "OL",
  statusInfo: {
    name: "Overload",
    description: "Fuera de rango+ (sobrecarga)"
  },
  type: "GS",
  typeInfo: {
    name: "Gross",
    description: "Peso bruto"
  },
  error: "overload",
  raw: "OL,GS,    0.000KG"
}
```

## 🎨 Panel de Debugging

### Sección de Estado

-  **Código**: ST, US, OL, UL
-  **Nombre**: Stable, Unstable, Overload, Underload
-  **Descripción**: Explicación del estado
-  **Color**: Verde (OK), Amarillo (Warning), Rojo (Error)

### Sección de Tipo

-  **Código**: GS, NT, TR
-  **Nombre**: Gross, Net, Tare
-  **Descripción**: Tipo de medición

### Badges

-  `ESTABLE` / `INESTABLE`: Estado de movimiento
-  `VÁLIDO` / `INVÁLIDO`: Estado de validez de datos

### Datos Raw

Muestra el formato original del stream y el objeto JavaScript parseado con colores:

-  🟡 Amarillo: Valores numéricos y strings
-  🟢 Verde: Booleanos true
-  🔴 Rojo: Booleanos false y errores

## 📖 Tabla de Referencias Integrada

Botón expandible que muestra:

1. **Códigos de Estado**: ST, US, OL, UL
2. **Tipos de Peso**: GS, NT, TR
3. **Unidades Soportadas**: KG, G, LB, OZ, T, MG, TON, GR
4. **Formato del Stream**: Ejemplos de formato

## 🔄 Casos de Prueba en el Simulador

### Secuencia 1: Estabilización Normal

```
US,GS,    0.125KG  → Inestable
US,GS,    0.498KG  → Inestable
ST,GS,    0.500KG  → Estable ✓
```

### Secuencia 2: Peso Neto

```
ST,NT,   12.345KG  → Peso neto estable
```

### Secuencia 3: Tara

```
ST,TR,    2.500KG  → Tara configurada
```

### Secuencia 4: Múltiples Unidades

```
ST,GS,  150.500G   → Gramos
ST,NT,   10.500LB  → Libras
ST,GS,  256.000OZ  → Onzas
```

### Secuencia 5: Sobrecarga

```
US,GS,  195.500KG  → Acercándose al límite
OL,GS,    0.000KG  → SOBRECARGA ⚠️
```

### Secuencia 6: Underload

```
UL,GS,   -0.500KG  → ERROR de sensor ⚠️
```

## 🛠️ Personalización

### Modificar la Secuencia de Pruebas

Edita `scripts/test-config-wizard.js`:

```javascript
const testSequences = [
	{
		value: 1.234,
		unit: 'kg',
		stable: true,
		valid: true,
		status: 'ST',
		statusInfo: {
			/* ... */
		},
		type: 'GS',
		typeInfo: {
			/* ... */
		},
		raw: 'ST,GS,    1.234KG',
	},
	// Agrega más casos...
];
```

### Cambiar el Intervalo de Envío

En `test-config-wizard.js` línea 137:

```javascript
}, 2000); // Cambiar a milisegundos deseados
```

## 📝 Uso en Producción

Una vez instalado el servicio real, el wizard se conecta automáticamente a:

```
ws://127.0.0.1:3333
```

No necesita configuración adicional. Solo abrir el archivo HTML en el navegador.

## 🐛 Debugging Tips

### Ver Mensajes WebSocket en DevTools

1. Abre las DevTools del navegador (F12)
2. Ve a la pestaña "Network"
3. Filtra por "WS" (WebSocket)
4. Click en la conexión para ver mensajes en tiempo real

### Ver Log del Servidor

El servidor de prueba muestra en consola:

```
📊 [1/18] ST,GS 0.5 kg | Stable:true Valid:true
```

### Verificar Conexión

El panel superior muestra:

-  🟢 **Conectado**: WebSocket activo
-  🔴 **Desconectado**: Sin conexión
-  🟡 **Conectando...**: Intentando conectar

## 🚀 Scripts NPM Disponibles

```bash
# Probar el parser sin interfaz
npm run test-parser

# Probar el wizard (servidor + navegador)
npm run test-wizard

# Iniciar servicio real
npm start

# Ver puertos COM disponibles
npm run list-ports
```

## 📐 Responsive Design

El wizard se adapta a diferentes tamaños de pantalla:

-  📱 **Móvil**: Grid de 1 columna
-  💻 **Desktop**: Grid de 2 columnas
-  🖥️ **Wide**: Máximo 800px de ancho

## 🎯 Casos de Uso

### 1. Verificar que el servicio esté funcionando

Abrir el wizard → Ver "Conectado" → Observar datos actualizándose

### 2. Diagnosticar problemas de lectura

Ver el panel de debugging → Verificar campos `stable` y `valid`

### 3. Verificar formato del stream

Ver "Datos Raw" → Comparar formato original vs parseado

### 4. Entender códigos de error

Click en "Mostrar Tabla de Referencias" → Ver explicación de cada código

### 5. Monitorear estabilidad

Observar el badge "ESTABLE/INESTABLE" → Esperar a que se estabilice

## 📚 Ver También

-  [WEIGHT_PARSER_REFERENCE.md](../docs/WEIGHT_PARSER_REFERENCE.md) - Referencia técnica del parser
-  [FORMATO_EJEMPLOS.md](../docs/FORMATO_EJEMPLOS.md) - Ejemplos visuales de formatos
-  [README.md](../README.md) - Documentación general del proyecto
