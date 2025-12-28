/**
 * WeightParser - Clase para parsear los datos de la balanza
 *
 * Formato esperado de la balanza (según screenshots):
 * ST,GS,    0.000KG
 *
 * Donde:
 * - Status codes: ST (Stable), US (Unstable), OL (Overload), UL (Underload)
 * - Weight types: GS (Gross/bruto), NT (Net/neto), TR (Tare/tara)
 * - Valor numérico con espacios de padding
 * - Unidad (KG, G, LB, OZ, T, MG, etc.)
 */

class WeightParser {
	constructor(config = {}) {
		// Códigos de estado soportados
		this.statusCodes = {
			ST: {
				name: 'Stable',
				stable: true,
				valid: true,
				description: 'Peso OK, estable',
			},
			US: {
				name: 'Unstable',
				stable: false,
				valid: true,
				description: 'Peso válido pero aún moviéndose',
			},
			OL: {
				name: 'Overload',
				stable: false,
				valid: false,
				error: 'overload',
				description: 'Fuera de rango+ (sobrecarga)',
			},
			UL: {
				name: 'Underload',
				stable: false,
				valid: false,
				error: 'underload',
				description: 'Fuera de rango- (por debajo de cero)',
			},
		};

		// Tipos de peso soportados
		this.weightTypes = {
			GS: { name: 'Gross', description: 'Peso bruto' },
			NT: { name: 'Net', description: 'Peso neto' },
			TR: { name: 'Tare', description: 'Tara' },
		};

		// Unidades de medida soportadas (en mayúsculas como vienen del stream)
		this.supportedUnits = ['KG', 'G', 'LB', 'OZ', 'T', 'MG', 'TON', 'GR'];

		// Patrón por defecto para balanzas que envían: ST,GS,    0.000KG
		this.pattern = config.pattern
			? new RegExp(config.pattern, 'i')
			: new RegExp(
					`(ST|US|OL|UL),(GS|NT|TR),\\s*([-+]?\\d*\\.?\\d+)\\s*(${this.supportedUnits.join(
						'|'
					)})`,
					'i'
			  );

		// Unidad por defecto (solo como fallback si no se puede detectar del stream)
		// Normalmente la unidad siempre se extrae del stream de la balanza
		this.unit = config.unit || 'kg';

		// Patrones alternativos para diferentes formatos de balanza
		this.alternativePatterns = [
			// Formato completo: STATUS,TYPE,VALUE UNIT
			new RegExp(
				`^(ST|US|OL|UL),(GS|NT|TR),\\s*([-+]?\\d*\\.?\\d+)\\s*(${this.supportedUnits.join(
					'|'
				)})\\s*$`,
				'i'
			),
			// Formato sin tipo de peso: STATUS,VALUE UNIT
			new RegExp(
				`^(ST|US|OL|UL),\\s*([-+]?\\d*\\.?\\d+)\\s*(${this.supportedUnits.join(
					'|'
				)})\\s*$`,
				'i'
			),
			// Formato simple: solo número y unidad
			new RegExp(
				`^\\s*([-+]?\\d*\\.?\\d+)\\s*(${this.supportedUnits.join(
					'|'
				)})\\s*$`,
				'i'
			),
			// Formato con tipo de peso sin status
			new RegExp(
				`^(GS|NT|TR),\\s*([-+]?\\d*\\.?\\d+)\\s*(${this.supportedUnits.join(
					'|'
				)})\\s*$`,
				'i'
			),
		];

		// Eventos conocidos que no son peso
		this.knownEvents = {
			SAVE: 'save',
			PRINT: 'print',
			ACC: 'accumulate',
			TOTAL: 'total',
			TARE: 'tare',
			ZERO: 'zero',
			CLEAR: 'clear',
			CLR: 'clear',
			HOLD: 'hold',
			RELEASE: 'release',
			ERR: 'error',
			CAL: 'calibrate',
		};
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

		// Limpiar la línea (trim) pero mantener mayúsculas como vienen
		line = line.trim();

		// 1. Detectar Eventos
		// Si es una línea de texto corto sin números, probablemente es un evento
		if (line.length < 20 && /^[a-zA-Z]+$/.test(line)) {
			const upperLine = line.toUpperCase();
			if (this.knownEvents[upperLine]) {
				return {
					isEvent: true,
					name: this.knownEvents[upperLine],
					raw: line,
					timestamp: new Date().toISOString(),
				};
			}
		}

		// Intentar con el patrón principal primero
		let match = line.match(this.pattern);

		if (match) {
			return this._buildWeightObject(match, line, true);
		}

		// Intentar con patrones alternativos
		for (const altPattern of this.alternativePatterns) {
			match = line.match(altPattern);
			if (match) {
				return this._buildWeightObject(match, line, false);
			}
		}

		// Si nada funcionó, intentar extraer cualquier número
		const numberMatch = line.match(/([-+]?\d+\.?\d*)/);
		if (numberMatch) {
			return {
				value: parseFloat(numberMatch[1]),
				unit: this.unit.toLowerCase(),
				stable: false,
				valid: false,
				status: 'unknown',
				statusInfo: {
					name: 'Unknown',
					description: 'Formato no reconocido',
				},
				type: 'unknown',
				typeInfo: { name: 'Unknown', description: 'Tipo no especificado' },
				raw: line,
			};
		}

		return null;
	}

	/**
	 * Construye el objeto de peso a partir del match del regex
	 * @private
	 */
	_buildWeightObject(match, line, isMainPattern) {
		let statusCode = null;
		let weightType = null;
		let value = null;
		let unit = this.unit;

		// Identificar los componentes del match
		for (let i = 1; i < match.length; i++) {
			const group = match[i];
			if (!group) continue;

			const upperGroup = group.toUpperCase();

			// Verificar si es un código de estado
			if (this.statusCodes[upperGroup]) {
				statusCode = upperGroup;
			}
			// Verificar si es un tipo de peso
			else if (this.weightTypes[upperGroup]) {
				weightType = upperGroup;
			}
			// Verificar si es un número
			else if (/^[-+]?\d*\.?\d+$/.test(group)) {
				value = parseFloat(group);
			}
			// Verificar si es una unidad
			else if (this.supportedUnits.includes(upperGroup)) {
				unit = upperGroup.toLowerCase();
			}
		}

		// Validar que al menos tengamos un valor
		if (value === null) {
			return null;
		}

		// Valores por defecto
		statusCode = statusCode || 'ST'; // Asumir estable si no hay código
		weightType = weightType || 'GS'; // Asumir bruto si no hay tipo

		const statusInfo = this.statusCodes[statusCode];
		const typeInfo = this.weightTypes[weightType];

		// Construir objeto de respuesta
		const result = {
			value: value,
			unit: unit,
			stable: statusInfo.stable,
			valid: statusInfo.valid,
			status: statusCode,
			statusInfo: {
				name: statusInfo.name,
				description: statusInfo.description,
			},
			type: weightType,
			typeInfo: {
				name: typeInfo.name,
				description: typeInfo.description,
			},
			raw: line,
		};

		// Agregar información de error si aplica
		if (statusInfo.error) {
			result.error = statusInfo.error;
		}

		return result;
	}

	/**
	 * Convierte el peso a diferentes unidades
	 * @param {number} value - Valor del peso
	 * @param {string} fromUnit - Unidad origen
	 * @param {string} toUnit - Unidad destino
	 * @returns {number} - Valor convertido
	 */
	static convert(value, fromUnit, toUnit) {
		// Factores de conversión a kilogramos
		const toKg = {
			kg: 1,
			g: 0.001,
			mg: 0.000001,
			lb: 0.453592,
			oz: 0.0283495,
			t: 1000, // tonelada métrica
			ton: 1000, // tonelada
			gr: 0.001, // gramo (alias)
		};

		// Factores de conversión desde kilogramos
		const fromKg = {
			kg: 1,
			g: 1000,
			mg: 1000000,
			lb: 2.20462,
			oz: 35.274,
			t: 0.001,
			ton: 0.001,
			gr: 1000,
		};

		const fromUnitLower = fromUnit.toLowerCase();
		const toUnitLower = toUnit.toLowerCase();

		// Convertir a kg primero, luego a la unidad destino
		const valueInKg = value * (toKg[fromUnitLower] || 1);
		return valueInKg * (fromKg[toUnitLower] || 1);
	}

	/**
	 * Retorna información sobre los códigos de estado soportados
	 * @returns {Object} - Mapa de códigos de estado
	 */
	getStatusCodes() {
		return this.statusCodes;
	}

	/**
	 * Retorna información sobre los tipos de peso soportados
	 * @returns {Object} - Mapa de tipos de peso
	 */
	getWeightTypes() {
		return this.weightTypes;
	}

	/**
	 * Retorna las unidades de medida soportadas
	 * @returns {Array} - Array de unidades
	 */
	getSupportedUnits() {
		return this.supportedUnits;
	}
}

module.exports = WeightParser;
