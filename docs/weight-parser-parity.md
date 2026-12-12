# AC17: paridad del parser con v1.1.0

`node --test tests/weight-parser.test.js` compara los bytes de `src/weight-parser.js` con el SHA-256 de `v1.1.0` y comprueba las salidas de `parse` y `convert` con datos sintéticos. El hash se obtuvo con `git show v1.1.0:src/weight-parser.js | shasum -a 256`. Incluso un cambio de finales de línea rompe la comparación. La prueba mide compatibilidad, no exactitud ni estabilidad física.

## GGA368: riesgo preexistente

En `v1.1.0` y `45d5700`, `NT, 10.500LB` y `7.890KG` no incluyen estado. El parser infiere `ST` y devuelve `stable: true` y `valid: true` en ambos casos. En cambio, `US, 3.456KG` conserva `US` y devuelve `stable: false`, `valid: true`. Sin unidad, `ST,NT, 12.345` conserva el número pero devuelve `unknown` y ambas banderas en `false`.

En ambas versiones, `src/index.js` reenvía las banderas en el evento WebSocket `weight`. Un consumidor que solo mire esas banderas puede confundir un valor inferido con una confirmación de la balanza. Esta regresión no decide qué lecturas físicas aceptar ni autoriza su uso.

## Seguimiento separado pendiente

Evaluar por protocolo cómo distinguir el estado informado del inferido y qué deben hacer los consumidores cuando falta el estado. Cualquier cambio de política o del parser requiere una decisión y pruebas propias, fuera de esta comparación.
