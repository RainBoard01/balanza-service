# Ejemplos de Formatos de Balanza

## Formato Estándar (Más Común)

```
ST,GS,    0.000KG
│  │      │     │
│  │      │     └─ Unidad (KG, G, LB, OZ, T, MG, TON, GR)
│  │      └─────── Valor numérico (puede tener espacios de padding)
│  └────────────── Tipo de peso (GS=Bruto, NT=Neto, TR=Tara)
└───────────────── Estado (ST=Estable, US=Inestable, OL=Sobrecarga, UL=Underload)
```

## Ejemplos por Caso de Uso

### 1. Pesaje Normal (Peso Bruto)

```
Inestable → Estabilizando → Estable
US,GS,    0.125KG
US,GS,    0.498KG
ST,GS,    0.500KG  ✅ USAR ESTE VALOR
```

### 2. Pesaje Neto (con Tara)

```
Configurando tara:
ST,TR,    2.500KG  → Contenedor pesa 2.5 kg

Pesando producto:
ST,GS,   10.500KG  → Peso total (contenedor + producto)
ST,NT,    8.000KG  → Peso neto (solo producto) ✅ USAR ESTE
```

### 3. Error: Sobrecarga

```
ST,GS,  150.000KG  → OK
US,GS,  195.000KG  → Aumentando peso
OL,GS,    0.000KG  → ❌ SOBRECARGA! Reducir peso
```

### 4. Error: Underload

```
ST,GS,    0.000KG  → OK (vacío)
UL,GS,   -0.500KG  → ❌ ERROR! Verificar sensor
```

### 5. Diferentes Unidades

```
ST,GS,  500.000G   → 500 gramos
ST,GS,    0.500KG  → 0.5 kilogramos (equivalente)
ST,GS,    1.102LB  → ~1.1 libras (equivalente)
ST,GS,   17.637OZ  → ~17.6 onzas (equivalente)
```

### 6. Valores Especiales

```
ST,GS,    0.000KG  → Balanza vacía
ST,GS,   -0.100KG  → Peso negativo (válido en algunos casos)
US,GS,    5.678KG  → Peso en movimiento (esperar)
ST,NT,    0.000KG  → Sin peso neto (solo tara)
```

## Formatos Alternativos Soportados

### Sin Tipo de Peso (asume GS)
```
ST,   12.345KG
US,    0.125KG
```

### Solo Tipo de Peso (asume ST)
```
GS,   10.000KG
NT,    8.000KG
TR,    2.000KG
```

### Solo Valor y Unidad (asume ST,GS)
```
    7.890KG
  150.500G
   10.250LB
```

## Secuencia Completa de Pesaje

```
1. Balanza vacía y estable
   ST,GS,    0.000KG  ✓

2. Se coloca objeto
   US,GS,    0.045KG  ↻ Inestable

3. Sigue moviéndose
   US,GS,    0.123KG  ↻ Inestable

4. Cerca del valor final
   US,GS,    0.497KG  ↻ Inestable

5. Se estabiliza
   ST,GS,    0.500KG  ✅ LISTO! Usar este valor

6. Confirmación (lecturas siguientes)
   ST,GS,    0.500KG  ✅ Confirmado
   ST,GS,    0.500KG  ✅ Confirmado
```

## Manejo de Errores

### Sobrecarga (OL)
```
Normal:       ST,GS,  145.000KG  ✓
Acercándose:  US,GS,  198.500KG  ⚠️
SOBRECARGA:   OL,GS,    0.000KG  ❌ DETENER! Reducir peso
```

**Acción**: Retirar peso hasta que vuelva a ST

### Underload (UL)
```
Normal:       ST,GS,    0.000KG  ✓
UNDERLOAD:    UL,GS,   -0.500KG  ❌ ERROR de sensor
```

**Acción**: 
1. Verificar conexiones
2. Recalibrar balanza
3. Revisar sensor de carga

## Recomendaciones de Implementación

### ✅ HACER

```javascript
// Esperar valores estables
if (result.stable && result.valid) {
  usarPeso(result.value);
}

// Distinguir entre bruto y neto
if (result.type === 'NT') {
  // Es peso neto (sin tara)
}

// Manejar errores
if (result.error === 'overload') {
  mostrarAlerta('Sobrecarga detectada');
}
```

### ❌ NO HACER

```javascript
// NO usar valores inestables sin verificar
usarPeso(result.value); // ❌ Puede estar en movimiento

// NO ignorar el flag valid
if (result.value > 0) { // ❌ Podría ser un OL o UL
  usarPeso(result.value);
}

// NO asumir siempre KG
mostrar(result.value + ' kg'); // ❌ Podría ser G, LB, etc.
mostrar(result.value + ' ' + result.unit); // ✅ Correcto
```

## Filtros Útiles

### Solo valores usables (estables y válidos)
```javascript
const esUsable = result => result && result.stable && result.valid;
```

### Solo peso neto estable
```javascript
const esPesoNetoEstable = result => 
  result && 
  result.stable && 
  result.valid && 
  result.type === 'NT';
```

### Detectar errores críticos
```javascript
const tieneError = result => 
  result && 
  !result.valid && 
  (result.error === 'overload' || result.error === 'underload');
```

## Tabla de Referencia Rápida

| Situación                  | Estado | Tipo | Stable | Valid | ¿Usar? |
|----------------------------|--------|------|--------|-------|--------|
| Peso estable bruto         | ST     | GS   | ✅     | ✅    | ✅ SÍ  |
| Peso estable neto          | ST     | NT   | ✅     | ✅    | ✅ SÍ  |
| Tara configurada           | ST     | TR   | ✅     | ✅    | ✅ SÍ  |
| Peso moviéndose            | US     | *    | ❌     | ✅    | ⚠️ ESPERAR |
| Sobrecarga                 | OL     | *    | ❌     | ❌    | ❌ NO  |
| Underload (error sensor)   | UL     | *    | ❌     | ❌    | ❌ NO  |
| Formato desconocido        | ?      | ?    | ❌     | ❌    | ❌ NO  |

## Conversiones entre Unidades

```
1 KG  = 1000 G
1 KG  = 2.20462 LB
1 KG  = 35.274 OZ
1 T   = 1000 KG
1 LB  = 16 OZ
1000 MG = 1 G
```

Usar el método `WeightParser.convert()` para conversiones automáticas.

