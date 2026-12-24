import { assert } from 'chai'
import { Decoder, Encoder, Tag, addExtension, decode, decodeMultiple, setSizeLimits } from '../node-index.js'

const encoder = new Encoder({ useRecords: false, tagUint8Array: false })
const encoded = value => Buffer.from(encoder.encode(value))
const hex = string => Buffer.from(string, 'hex')
const items = (...parts) => Buffer.concat([hex('99' + parts.length.toString(16).padStart(4, '0')), ...parts])
const table = (values, prefixes, suffixes, rump) =>
	Buffer.concat([hex('d83384'), encoded(values), encoded(prefixes), encoded(suffixes), rump])
const first = hex('e0') // reference to the first packed value
const prefixed = item => Buffer.concat([hex('d8e1'), item]) // tag 225, the second prefix
const suffixed = item => Buffer.concat([hex('d8d8'), item]) // tag 216, the first suffix

// each level is a table whose only value is the outer value joined to itself
function doubling(levels) {
	const level = hex('d8338481d8e1e082f6e080')
	return Buffer.concat([hex('d8338481810082f6e080'), ...Array(levels).fill(level), first])
}
// an array that is small in memory, but whose string form doubles with every level
function sharedNesting(levels = 40) {
	let value = 'd81c80'
	for (let i = levels; i; i--) value = 'd81c82' + value + 'd81d18' + i.toString(16).padStart(2, '0')
	return hex(value)
}

function prefixedText(levels) {
	const level = hex('d8338481d8e1e082f6e080')
	return Buffer.concat([hex('d8338481616182f6616180'), ...Array(levels).fill(level), first])
}
function assertThrown(callback) {
	try {
		callback()
	} catch (error) {
		return error
	}
	assert.fail('expected an error')
}

suite('expansion limits', function () {
	this.timeout(10000)
	const defaults = { maxArraySize: 112810000, maxMapSize: 16810000, maxObjectSize: 16710000, maxPackedExpansion: 0x4000000 }
	teardown(() => setSizeLimits(defaults))

	test('packed prefixes and suffixes still join', () => {
		const rump = items(prefixed(encoded('b')), suffixed(encoded('b')))
		assert.deepStrictEqual(decode(table([0], [null, 'a'], ['c'], rump)), ['ab', 'bc'])
		assert.deepStrictEqual(decode(table([0], [null, [1]], [[3]], items(prefixed(encoded([2])), suffixed(encoded([2]))))), [[1, 2], [2, 3]])
		assert.deepStrictEqual(decode(table([0], [null, { a: 1, b: 1 }], [], prefixed(encoded({ b: 2 })))), { a: 1, b: 2 })
		assert.strictEqual(decode(table([0], [null, 'a'], [], prefixed(encoded(5)))), 'a5')
		assert.strictEqual(decode(doubling(10)).length, 1024)
	})

	test('nested tables can not expand without bound', () => {
		assert.throws(() => decode(doubling(40)), /Packed expansion exceeds 67108864 bytes/)
		assert.strictEqual(decode(encoded(1)), 1, 'decoder is still usable')
	})

	test('joined arrays and objects follow the size limits', () => {
		setSizeLimits({ maxArraySize: 1000, maxObjectSize: 3 })
		assert.strictEqual(decode(doubling(9)).length, 512)
		assert.throws(() => decode(doubling(10)), /Array length exceeds 1000/)
		const join = object => decode(table([0], [null, { a: 1, b: 2 }], [], prefixed(encoded(object))))
		assert.deepStrictEqual(join({ a: 3, b: 4, c: 5 }), { a: 3, b: 4, c: 5 }, 'shared properties count once')
		assert.throws(() => join({ c: 3, d: 4 }), /Property count exceeds 3/)
	})

	test('maxPackedExpansion is configurable, covers every type, and resets for each call', () => {
		setSizeLimits({ maxPackedExpansion: 1000 })
		for (const [prefix, value] of [['x'.repeat(300), 'y'], [Array(50).fill(1), [1]], [Object.fromEntries([...'abcdefghijkl'].map(key => [key, 1])), { m: 1 }]]) {
			const source = count => table([0], [null, prefix], [], items(...Array(count).fill(prefixed(encoded(value)))))
			for (let i = 0; i < 5; i++) assert.strictEqual(decode(source(2)).length, 2)
			assert.throws(() => decode(source(50)), /Packed expansion exceeds 1000 bytes/)
		}
		assert.throws(() => decode(table(['abcdefghijkl'], [null, {}], [], items(...Array(50).fill(prefixed(first))))), /Packed expansion exceeds 1000 bytes/)
		setSizeLimits({ maxPackedExpansion: 0 })
		assert.strictEqual(decode(table([0], [null, 'a'], [], prefixed(encoded('b')))), 'ab', 'less than the source size')
		assert.throws(() => decode(doubling(10)), /Packed expansion exceeds 0 bytes/)
		setSizeLimits({ maxPackedExpansion: NaN })
		assert.throws(() => decode(doubling(10)), /Packed expansion exceeds 0 bytes/, 'an invalid limit is ignored')
	})

	test('decodeMultiple and nested decodes share one budget', () => {
		setSizeLimits({ maxPackedExpansion: 1000 })
		const source = table([0], [null, 'x'.repeat(100)], [], items(...Array(6).fill(prefixed(encoded('y')))))
		assert.strictEqual(decodeMultiple(Buffer.concat([source, source])).length, 2)
		assert.throws(() => decodeMultiple(Buffer.concat([source, source, source])), /Packed expansion exceeds/)
		let count = 0
		decodeMultiple(Buffer.alloc(20), () => { count += decode(source).length })
		assert.strictEqual(count, 120, 'a forEach callback has its own budget')
		addExtension({ tag: 43312, decode: bytes => new Decoder().decode(bytes) })
		const embedded = count => items(...Array(count).fill(encoded(new Tag(source, 43312))))
		assert.strictEqual(decode(embedded(2)).length, 2)
		assert.throws(() => decode(embedded(3)), /Packed expansion exceeds/)
	})

	test('converting a referenced value repeatedly is limited', () => {
		setSizeLimits({ maxPackedExpansion: 10000 })
		const list = Array(200).fill(0).map((_, i) => i), bytes = Buffer.alloc(2000, 1)
		const cases = { set: ['d90102', list], record: ['d869', [0xe000, ['a'], ...list]], bigint: ['c2', bytes], 'big endian typed array': ['d841', bytes] }
		for (const [label, [tag, value]] of Object.entries(cases)) {
			const source = count => table([value], [], [], items(...Array(count).fill(Buffer.concat([hex(tag), first]))))
			assert.strictEqual(decode(source(1)).length, 1, label)
			assert.throws(() => decode(source(60)), /Packed expansion exceeds/, label)
		}
	})

	test('a referenced byte string that an extension decodes is limited', () => {
		addExtension({ tag: 43313, decode: bytes => new Decoder().decode(bytes) })
		const source = count => table([encoded(new Set(Array(200).fill(0).map((_, i) => i)))], [], [], items(...Array(count).fill(hex('d9a931e0'))))
		setSizeLimits({ maxPackedExpansion: 0 })
		assert.strictEqual(decode(source(1))[0].size, 200)
		assert.throws(() => decode(source(5)), /Packed expansion exceeds/)
	})

	test('sets are only made from arrays', () => {
		for (const collection of ['d9010283010203', 'd90103a10102'])
			assert.throws(() => decode(hex('82d81c' + collection + 'd90102d81d00')), /must be an array/)
	})

	test('a cyclic value that resolves to a reference is limited', () => {
		setSizeLimits({ maxPackedExpansion: 10000 })
		const object = Object.fromEntries(Array(50).fill(0).map((_, i) => ['k' + i, i]))
		// tag 28 on a table that refers to its own id, and then results in the shared object
		const copy = i => Buffer.concat([hex('d81cd8338481d81d19'), hex(i.toString(16).padStart(4, '0')), hex('8080d81d00')])
		const source = count => items(Buffer.concat([hex('d81c'), encoded(object)]), ...Array(count).fill(0).map((_, i) => copy(i + 1)))
		assert.deepStrictEqual(decode(source(1)), [object, object])
		assert.throws(() => decode(source(50)), /Packed expansion exceeds/)
	})

	test('a cyclic value that is read twice is still accounted for', () => {
		const source = count => items(Buffer.concat([hex('d81c'), encoded(Array(200).fill(0).map((_, i) => i))]), hex('d81c80'),
			// a Map with itself, a set of the shared array, and a table that replaces the array for the second read
			...Array(count).fill(0).map((_, i) => Buffer.concat([hex('d8338481d81d008080d81cd90103a300d81d18'), Buffer.from([2 + i * 3]), hex('01d81cd90102e002d8338481d81d01808000')])))
		setSizeLimits({ maxPackedExpansion: 0 })
		assert.throws(() => decode(source(20)), /Packed expansion exceeds/)
	})

	test('nested cyclic values can not repeat their content without bound', () => {
		// each level is a set that contains itself and the next level
		const nested = (levels, id, content) => Buffer.concat([
			...Array(levels).fill(0).map((_, i) => hex('d81cd9010282d81d19' + (id + i).toString(16).padStart(4, '0'))), content])
		const array = Buffer.concat([hex('d81c'), encoded(Array(50000).fill(0))])
		assert.throws(() => decode(items(array, nested(400, 1, hex('d81cd90102d81d00')))), /Packed expansion exceeds/)
		assert.throws(() => decode(nested(400, 0, array)), /Packed expansion exceeds/)
		setSizeLimits({ maxPackedExpansion: 0 })
		assert.strictEqual(decode(nested(1, 0, array)).size, 2)
	})

	test('a cyclic Map with a long array decodes', () => {
		const map = new Map([['list', Array(1000).fill(1)]])
		map.set('self', map)
		const clone = new Encoder({ structuredClone: true })
		assert.strictEqual(clone.decode(clone.encode(map)).get('list').length, 1000)
	})

	test('a referenced bignum is not converted to text repeatedly', () => {
		setSizeLimits({ maxPackedExpansion: 20000 })
		for (const tag of ['d81b8260e0', 'd81b8266526567457870e0', 'c48200e0', 'c482e001', 'a1e000']) {
			const source = count => table([10n ** 1000n], [], [], items(...Array(count).fill(hex(tag))))
			assert.strictEqual(decode(source(2)).length, 2)
			assert.throws(() => decode(source(40)), /Packed expansion exceeds/)
		}
	})

	test('joining a referenced bignum to text is limited', () => {
		setSizeLimits({ maxPackedExpansion: 100000 })
		const source = count => table([10n ** 1000n], [null, 'a'], [], items(...Array(count).fill(prefixed(first))))
		assert.strictEqual(decode(source(2))[1], 'a1' + '0'.repeat(1000))
		assert.throws(() => decode(source(30)), /Packed expansion exceeds/)
	})

	test('nested decodes share the limit of packed tables, and one copy of the source', () => {
		const sources = new Set()
		addExtension({ tag: 43315, decode: bytes => { sources.add(bytes.buffer); return decode(bytes) } })
		const inner = table(Array(20000).fill(1), [], [], items(...Array(400).fill(hex('d833848101808001'))))
		setSizeLimits({ maxPackedExpansion: 100000 })
		assert.strictEqual(decode(table([inner], [], [], items(hex('d9a933e0')))).length, 1)
		assert.throws(() => decode(table([inner], [], [], items(...Array(4).fill(hex('d9a933e0'))))), /Packed expansion exceeds/)
		sources.clear()
		assert.strictEqual(decode(items(...Array(20).fill(hex('d9a9334101')))).length, 20)
		assert.isAtMost(sources.size, 2)
	})

	test('an extension can continue after an expansion error', () => {
		setSizeLimits({ maxPackedExpansion: 1000 })
		addExtension({ tag: 43314, decode: bytes => { try { return decode(bytes) } catch (error) { return 'failed' } } })
		const small = table([0], [null, 'x'.repeat(100)], [], items(...Array(6).fill(prefixed(encoded('y')))))
		assert.deepStrictEqual(decode(items(encoded(new Tag(doubling(20), 43314)), small))[0], 'failed')
	})

	// each definition has 60 references to a key of 1000 characters, and enough records to compile a reader
	const definitions = Array.from({ length: 30 }, (_, i) => {
		const id = '19e0' + i.toString(16).padStart(2, '0'), length = hex('983c')
		return Buffer.concat([hex('d9dffe83' + id), length, Buffer.alloc(60, 0xe0),
			items(...Array(3).fill(Buffer.concat([hex('d9' + id.slice(2)), length, Buffer.alloc(60, 1)])))])
	})
	function countCompiled(callback) {
		const { Function } = globalThis
		let compiled = 0
		globalThis.Function = function(...args) { compiled++; return Function(...args) }
		try {
			callback()
		} finally {
			globalThis.Function = Function
		}
		return compiled
	}

	test('repeated long record keys are not compiled without limit', () => {
		const key = 'k'.repeat(1000)
		const compiled = countCompiled(() =>
			assert.deepStrictEqual(decode(table([key], [], [], items(...definitions))), Array(30).fill(Array(3).fill({ [key]: 1 }))))
		assert.strictEqual(compiled, 17) // about 1 MB
	})

	test('a decoder does not keep expanded record definitions', () => {
		const levels = 12, level = hex('d8338481d8e1e082f6e080')
		const expanded = content => Buffer.concat([hex('d83384'), encoded([content]), hex('0082f6e080').subarray(1), ...Array(levels).fill(level), first])
		for (const content of [[''], 'key'.repeat(100)]) {
			const decoder = new Decoder({ structures: [] })
			assert.throws(() => decoder.decode(Buffer.concat([hex('d9dffe8319e000'), typeof content === 'string' ? hex('81') : hex(''), expanded(content), hex('01')])), /larger than the source/)
			assert.strictEqual(decoder.structures.length, 0)
		}
	})

	test('a sequence shares the limit of compiled keys', () => {
		const compiled = countCompiled(() =>
			decodeMultiple(Buffer.concat([table(['k'.repeat(1000)], [], [], definitions[0]), ...definitions.slice(1)]), () => {}))
		assert.strictEqual(compiled, 17)
	})

	test('bundles that share one long string are limited', () => {
		const text = encoded('x'.repeat(1000000))
		const bundles = count => {
			const parts = [hex('99' + count.toString(16).padStart(4, '0'))]
			for (let i = 0; i < count; i++) {
				const offset = (count - i) * 13 - 4 // each is 13 bytes, and the offset starts at its fifth byte
				parts.push(hex('d9dff9821a' + offset.toString(16).padStart(8, '0') + 'ce1903e8'))
			}
			return Buffer.concat([...parts, text, hex('60')])
		}
		assert.deepStrictEqual(decode(bundles(2)), Array(2).fill('x'.repeat(1000)))
		assert.throws(() => decode(bundles(1000)), /Packed expansion exceeds/)
	})

	test('encoded bundles are never limited', () => {
		setSizeLimits({ maxPackedExpansion: 0 })
		const bundler = new Encoder({ useRecords: false, bundleStrings: true })
		const data = Array.from({ length: 20000 }, (_, i) => ['some text ' + i, 'un texte plus élevé ' + i, new RegExp('a regular expression ' + i)])
		assert.deepStrictEqual(bundler.decode(bundler.encode(data)), data)
	})

	test('a cut-off bundled string is incomplete, and is not read past the end', () => {
		const source = hex('82d9dff9821a00000013cf1841d9dff9821a0000000acf006078416060')
		const error = assertThrown(() => decode(Buffer.concat([source, Buffer.alloc(63, 120)]), source.length))
		assert.isTrue(error.incomplete)
	})

	test('a record definition can not be an unfinished shared array', () => {
		const text = hex('d81c82d9dffe8319e000d81d0001')
		const decoder = new Decoder({ structures: [] })
		assert.throws(() => decoder.decode(Buffer.concat([text, prefixedText(17)])), /Record definition can not contain itself/)
		assert.isUndefined((decoder.structures[0] || [])[1])
	})

	test('a decoder does not keep many expanded keys, or keys that are arrays', () => {
		const text = 'k'.repeat(1000)
		// each key is a different result of joining the prefix
		const keys = Array.from({ length: 200 }, (_, i) => prefixed(encoded('key' + i)))
		const define = keys => Buffer.concat([hex('d9dffe83'), hex('19e000'), keys, hex('01')])
		const decoder = new Decoder({ structures: [] })
		assert.throws(() => decoder.decode(table([0], [null, text], [], define(items(...keys)))), /Record definition is larger than the source/)
		assert.throws(() => decoder.decode(table([0], [null, [text]], [], define(items(prefixed(encoded(['a'])))))), /Invalid property name type/)
		assert.strictEqual(decoder.structures.length, 0)
	})

	test('a referenced record definition is only checked once', () => {
		const keys = Buffer.concat([hex('9a00100000'), Buffer.alloc(0x100000)]) // 1M numeric keys
		const definitions = Buffer.concat([hex('99ffff'), ...Array(65535).fill(hex('d9dfff8219e000e0'))])
		const start = Date.now()
		assert.strictEqual(decode(Buffer.concat([hex('d8338481'), keys, hex('8080'), definitions])).length, 65535)
		assert.isBelow(Date.now() - start, 5000)
	})

	test('large bignums take less than quadratic time', () => {
		for (const length of [1, 9, 31, 32, 33, 64, 65, 1000, 4097]) {
			const digits = Array.from({ length }, (_, i) => ((i * 37 + 129) & 0xff).toString(16).padStart(2, '0')).join('')
			const value = BigInt('0x' + digits)
			const source = Buffer.concat([hex('c259' + length.toString(16).padStart(4, '0')), hex(digits)])
			assert.strictEqual(decode(source), value)
			source[0] = 0xc3
			assert.strictEqual(decode(source), BigInt(-1) - value)
			assert.strictEqual(decode(encoded(value)), value)
			assert.strictEqual(decode(encoded(-value)), -value)
		}
		assert.strictEqual(decode(hex('c240')), BigInt(0))
		assert.strictEqual(decode(hex('c2420001')), BigInt(1))
		const start = Date.now()
		const value = decode(Buffer.concat([hex('c25a00200000'), Buffer.alloc(0x200000, 0xab)]))
		assert.strictEqual(decode(encoded(value)), value)
		assert.isBelow(Date.now() - start, 5000)
	})

	test('data without references is never limited', () => {
		setSizeLimits({ maxPackedExpansion: 0 })
		const values = [new Set(Array(5000).fill(0).map((_, i) => i)), new Float64Array(5000), new Uint16Array(3), 2n ** 200n, [new Set([new Set([1]), 2])]]
		for (const options of [{}, { pack: true }, { structuredClone: true }, { copyBuffers: true }]) {
			const encoder = new Encoder(options)
			assert.deepStrictEqual(encoder.decode(encoder.encode(values)), values)
		}
		const strings = Array(100).fill({ name: 'a repeated string', other: 'another one' })
		const pack = new Encoder({ pack: true })
		assert.deepStrictEqual(pack.decode(pack.encode(strings)), strings)
		const cyclic = new Map([['data', new Float64Array(1000)]])
		cyclic.set('self', cyclic)
		const clone = new Encoder({ structuredClone: true, copyBuffers: true })
		const copy = clone.decode(clone.encode(cyclic))
		assert.strictEqual(copy.get('data').length, 1000)
		// structures as written for saveStructures
		assert.strictEqual(decode(hex('d9dffe8319e000816161da5368726401')).structures.length, 1)
	})

	test('nested tables can not copy a large outer table repeatedly', () => {
		const inner = hex('d833848101808001')
		setSizeLimits({ maxPackedExpansion: 1000 })
		assert.throws(() => decode(table(Array(20000).fill(1), [], [], items(...Array(1000).fill(inner)))), /Packed expansion exceeds/)
		const shared = Buffer.concat([hex('d81c'), encoded(Array(20000).fill(1))])
		assert.throws(() => decode(items(shared, ...Array(1000).fill(hex('d83384d81d00808001')))), /Packed expansion exceeds/)
	})
})

suite('tags do not convert arrays or objects', function () {
	this.timeout(10000)
	const nested = sharedNesting()
	const field = name => encoded(name)
	const cases = {
		'date string': [hex('c0'), nested],
		'epoch date': [hex('c1'), nested],
		'bigint': [hex('c2'), nested],
		'negative bigint': [hex('c3'), nested],
		'decimal fraction exponent': [hex('c482'), nested, hex('01')],
		'decimal fraction mantissa': [hex('c48201'), nested],
		'bigfloat exponent': [hex('c582'), nested, hex('01')],
		'bigfloat mantissa': [hex('c58201'), nested],
		'regexp source': [hex('d81b82'), field('RegExp'), nested],
		'regexp flags': [hex('d81b83'), field('RegExp'), field('a'), nested],
		'typed array buffer': [hex('d856a1'), field('buffer'), hex('81'), nested],
		'typed array length': [hex('d840a1'), field('buffer'), hex('1a11e1a300')],
		'big endian typed array': [hex('d852'), nested],
		'epoch date string': [hex('c1'), field('1')],
		'decimal fraction string': [hex('c48201'), field('1')],
		'bundled string length': [hex('d9dff9821a00000008'), hex('ce6131'), hex('6060')],
		'bundled string position': [hex('d9dff982'), nested, hex('00')],
		'first bundled string length': [hex('d9dff9821a'), hex((nested.length + 6).toString(16).padStart(8, '0')), hex('ce'), nested, hex('6060')],
		'second bundled string length': [hex('d9dff9821a'), hex((nested.length + 6).toString(16).padStart(8, '0')), hex('cf'), nested, hex('6060')],
		'fractional bundled string length': [hex('d9dff9821a00000009'), hex('cff93e00'), hex('6060')],
		'negative bundled string length': [hex('d9dff9821a00000007'), hex('cf20'), hex('6060')],
		'record definitions text id': [hex('d9dffe83'), field('57344'), hex('816161'), hex('01')],
		'record id': [hex('d9dfff83'), nested, hex('816161'), hex('01')],
		'legacy record id': [hex('d86983'), nested, hex('816161'), hex('01')],
		'legacy record length': [hex('d869a1'), field('length'), hex('1a3b9aca00')],
		'record definitions id': [hex('d9dffe83'), nested, hex('816161'), hex('01')],
		'string prefix': [hex('d833848100'), hex('82f66161'), hex('80'), hex('d8e1'), nested],
		// the first two reads use no keys, the third compiles a reader from them
		'record key': [hex('d9dffe83'), hex('19e000'), hex('81'), nested, hex('83d9e00080d9e00080d9e0008101')]
	}
	for (const [label, parts] of Object.entries(cases)) {
		test(label, () => {
			assert.throws(() => decode(Buffer.concat(parts)), /expected a|must be an array|Invalid property name type|Invalid bundled string position or length/)
		})
	}

	test('valid content still decodes', () => {
		assert.strictEqual(decode(hex('c074323031332d30332d32315432303a30343a30305a')).getTime(), 1363896240000)
		assert.strictEqual(decode(hex('c48221196ab3')), 273.15)
		assert.strictEqual(decode(hex('c5822003')), 1.5)
		assert.strictEqual(decode(encoded(/a+/gi)).flags, 'gi')
		assert.strictEqual(decode(encoded(new TypeError('x'))).message, 'x')
		const error = new Error()
		error.message = { code: 1 } // possible to encode, so it must decode
		assert.strictEqual(decode(encoded(error)).message, '[object Object]')
		assert.strictEqual(decode(Buffer.concat([hex('d81b82'), nested, nested])).message, '[object Object]')
	})

	test('a record id that no tag can refer to is not stored', () => {
		// followed by tag 'Shrd', which copies the structures
		const [record, shared] = decode(hex('82d9dfff831a0fffffff81616101da5368726401'))
		assert.deepStrictEqual(record, { a: 1 })
		assert.strictEqual(shared.structures.length, 0)
	})
})
