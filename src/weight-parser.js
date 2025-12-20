/**
 * WeightParser - Clase para parsear los datos de la balanza
 * 
 * Formato esperado de la balanza (según screenshots):
 * ST,GS,    0.000KG
 * 
 * Donde:
 * - ST: Status indicator
 * - GS: Gross weight (peso bruto) / puede ser también NT para neto
 * - Valor numérico con espacios de padding
 * - Unidad (KG)
 */

class WeightParser {
  constructor(config = {}) {
    // Patrón por defecto para balanzas que envían: ST,GS,    0.000KG
    this.pattern = config.pattern 
      ? new RegExp(config.pattern, 'i')
      : /ST,([GN][ST]),\s*([-+]?\d*\.?\d+)\s*KG/i;
    
    this.unit = config.unit || 'kg';
    
    // Patrones alternativos para diferentes formatos de balanza
    this.alternativePatterns = [
      // Formato simple: solo número y unidad
      /^\s*([-+]?\d*\.?\d+)\s*(KG|LB|G|OZ)\s*$/i,
      // Formato con status
      /^(ST|US),\s*([-+]?\d*\.?\d+)\s*(KG|LB|G|OZ)\s*$/i,
      // Formato con tipo de peso (GS=Gross, NT=Net)
      /^([A-Z]{2}),([A-Z]{2}),\s*([-+]?\d*\.?\d+)\s*(KG|LB|G|OZ)\s*$/i
    ];
  }

  /**
   * Parsea una línea de datos de la balanza
   * @param {string} line - Línea raw recibida del puerto serial
   * @returns {Object|null} - Objeto con el peso parseado o null si no se pudo parsear
   */
  parse(line) {
    if (!line || typeof line !== 'string') {
      return null;
    }

    // Intentar con el patrón principal
    let match = line.match(this.pattern);
    
    if (match) {
      // Determinar si el peso es estable basado en el status
      // ST = Stable, US = Unstable
      const statusIndicator = line.substring(0, 2).toUpperCase();
      const isStable = statusIndicator === 'ST';
      
      // El valor puede estar en diferentes grupos según el patrón
      const value = parseFloat(match[2] || match[1]);
      const unit = (match[3] || this.unit).toLowerCase();
      
      return {
        value: value,
        unit: unit,
        stable: isStable,
        type: match[1] || 'GS', // GS = Gross (bruto), NT = Net (neto)
        raw: line
      };
    }

    // Intentar con patrones alternativos
    for (const altPattern of this.alternativePatterns) {
      match = line.match(altPattern);
      if (match) {
        // Encontrar el valor numérico en los grupos
        let value = null;
        let unit = this.unit;
        
        for (const group of match.slice(1)) {
          if (group && /^[-+]?\d*\.?\d+$/.test(group)) {
            value = parseFloat(group);
          } else if (group && /^(KG|LB|G|OZ)$/i.test(group)) {
            unit = group.toLowerCase();
          }
        }
        
        if (value !== null) {
          return {
            value: value,
            unit: unit,
            stable: true, // Asumir estable si no hay indicador
            type: 'GS',
            raw: line
          };
        }
      }
    }

    // Si nada funcionó, intentar extraer cualquier número
    const numberMatch = line.match(/([-+]?\d+\.?\d*)/);
    if (numberMatch) {
      return {
        value: parseFloat(numberMatch[1]),
        unit: this.unit,
        stable: false,
        type: 'unknown',
        raw: line
      };
    }

    return null;
  }

  /**
   * Convierte el peso a diferentes unidades
   */
  static convert(value, fromUnit, toUnit) {
    const toKg = {
      'kg': 1,
      'g': 0.001,
      'lb': 0.453592,
      'oz': 0.0283495
    };

    const fromKg = {
      'kg': 1,
      'g': 1000,
      'lb': 2.20462,
      'oz': 35.274
    };

    const valueInKg = value * (toKg[fromUnit.toLowerCase()] || 1);
    return valueInKg * (fromKg[toUnit.toLowerCase()] || 1);
  }
}

module.exports = WeightParser;

