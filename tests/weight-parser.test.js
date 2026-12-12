const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const WeightParser = require('../src/weight-parser');

test('AC17: el parser conserva los bytes de v1.1.0', () => {
	const source = readFileSync(require.resolve('../src/weight-parser'));
	assert.equal(
		createHash('sha256').update(source).digest('hex'),
		'd893d746763e91bcdd4a69d359f26facf469ea51bead959192945441f63aafec'
	);
});

const frames = [
	['ST,GS,    0.000KG\r\n', 0, 'kg', 'ST', 'GS', true, true],
	['ST,NT,   +12.345KG', 12.345, 'kg', 'ST', 'NT', true, true],
	['ST,TR,  150.500G', 150.5, 'g', 'ST', 'TR', true, true],
	['US,GS,    0.498KG', 0.498, 'kg', 'US', 'GS', false, true],
	['OL,NT, 9999.999KG', 9999.999, 'kg', 'OL', 'NT', false, false, 'overload'],
	['UL,GS,   -0.001KG', -0.001, 'kg', 'UL', 'GS', false, false, 'underload'],
	['ST,GS,-0.500KG', -0.5, 'kg', 'ST', 'GS', true, true],
	['US, 3.456KG', 3.456, 'kg', 'US', 'GS', false, true],
	// GGA368: ST inferido en estas dos tramas sin estado, no estabilidad física.
	['NT, 10.500LB', 10.5, 'lb', 'ST', 'NT', true, true],
	['    7.890KG', 7.89, 'kg', 'ST', 'GS', true, true],
	['ST,NT, 12.345', 12.345, 'kg', 'unknown', 'unknown', false, false],
];

for (const [line, value, unit, status, type, stable, valid, error] of frames) {
	test(`paridad con v1.1.0: ${JSON.stringify(line)}`, () => {
		const result = new WeightParser().parse(line);
		assert.equal(result.value, value);
		assert.equal(result.unit, unit);
		assert.equal(result.status, status);
		assert.equal(result.type, type);
		assert.equal(result.stable, stable);
		assert.equal(result.valid, valid);
		assert.equal(result.error, error);
		assert.equal(result.raw, line.trim());
	});
}

test('no produce un peso sin valor numérico', () => {
	const parser = new WeightParser();
	assert.equal(parser.parse('ST,NT,    '), null);
	assert.equal(parser.parse('   '), null);
});

test('convierte pesos métricos e imperiales', () => {
	assert.equal(WeightParser.convert(1.25, 'KG', 'g'), 1250);
	assert.equal(WeightParser.convert(500, 'g', 'kg'), 0.5);
	assert.equal(WeightParser.convert(1, 'lb', 'kg'), 0.453592);
	assert.equal(WeightParser.convert(1, 'kg', 'lb'), 2.20462);
});
