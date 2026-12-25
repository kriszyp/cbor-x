import { assert } from 'chai'
import { Encoder, decode } from '../node-index.js'

const objects = [Object.prototype, Array.prototype, Function.prototype, Object, Array, Array.prototype.push]

suite('property names used by the record encoder', () => {
	const configurations = {
		'own records': () => new Encoder(),
		'shared structures': () => new Encoder({ structures: [] }),
		'limited shared structures': () => new Encoder({ structures: [], maxSharedStructures: 2 }),
		'sequential': () => new Encoder({ sequential: true }),
	}
	// JSON.parse, so that __proto__ is an ordinary property
	const payloads = {
		'Object.prototype': '[{},{"__keys__":1,"constructor":2,"prototype":3,"__proto__":4,"polluted":5}]',
		'Array.prototype': '[{"x":1},{"x":1,"__keys__":1,"__proto__":2,"polluted":3}]',
		'Array': '[{},{"__keys__":1,"constructor":2}]',
		'an array method': '[{},{"__keys__":1,"push":2,"polluted":3}]',
	}
	for (const configuration in configurations) {
		for (const target in payloads) {
			test(`${configuration} can not change ${target}`, () => {
				const before = objects.map(Reflect.ownKeys)
				let after
				try {
					const encoder = configurations[configuration]()
					if (configuration.startsWith('limited')) encoder.encode([{ b: 1 }, { c: 1 }, { d: 1 }]) // use up the shared structures
					for (let i = 0; i < 3; i++) encoder.encode(JSON.parse(payloads[target]))
				} finally {
					after = objects.map(Reflect.ownKeys)
					objects.forEach((object, i) => {
						for (const key of after[i]) if (!before[i].includes(key)) delete object[key]
					})
				}
				assert.deepEqual(after, before)
			})
		}

		if (configuration === 'sequential') continue // one instance can not alternate between encoding and decoding a sequence
		test(`${configuration} round trip a __keys__ property`, () => {
			const encoder = configurations[configuration]()
			const values = [{ a: 1 }, { a: 1, __keys__: 2 }, { a: 1, __keys__: 2, 0: 3 }, { a: 1, __keys__: { length: 4 } }, { __keys__: 5 }, { a: 6 }]
			assert.deepEqual(encoder.decode(encoder.encode(values[1])), values[1]) // before { a: 1 } has a record
			for (let i = 0; i < 3; i++) {
				for (const value of values) assert.deepEqual(encoder.decode(encoder.encode(value)), value)
				assert.deepEqual(encoder.decode(encoder.encode(values)), values)
			}
		})
	}

	const items = function* () { yield { a: 1 } }
	const streamed = value => decode(Buffer.concat([...new Encoder({ useRecords: false }).encodeAsIterable(value)]))

	for (const name of ['__proto__', 'toString', 'async', 'element']) {
		test(`an iterable under ${name} can be streamed`, () => {
			const before = Reflect.ownKeys(Object.prototype)
			const value = JSON.parse(`{"${name}":{"polluted":null}}`)
			Object.getOwnPropertyDescriptor(value, name).value.polluted = items()
			let result, after
			try {
				result = streamed(value)
			} finally {
				after = Reflect.ownKeys(Object.prototype)
				for (const key of after) if (!before.includes(key)) delete Object.prototype[key]
			}
			assert.deepEqual(after, before)
			assert.deepEqual(result, { [name === '__proto__' ? '__proto_' : name]: { polluted: [{ a: 1 }] } })
		})
	}

	test('long strings next to an iterable are streamed as strings', () => {
		const strings = ['b'.repeat(300), 'c'.repeat(300), 'd'.repeat(300)]
		assert.deepEqual(streamed([items(), ...strings]), [[{ a: 1 }], ...strings])
		assert.deepEqual(streamed(new Set([items(), ...strings]).values()), [[{ a: 1 }], ...strings])
	})

	test('values from an async iterator are streamed as they are', async () => {
		const values = ['b'.repeat(300), 'c', '', 5, 0, true, false, null, 2n ** 70n, { a: 'd'.repeat(300) }, ['e'.repeat(300)]]
		const source = (async function* () { yield* values })()
		const chunks = []
		for await (const chunk of new Encoder({ useRecords: false }).encodeAsAsyncIterable({ source, last: 1 })) chunks.push(Buffer.from(chunk))
		assert.deepEqual(decode(Buffer.concat(chunks)), { source: values, last: 1 })
	})

	test('a function that can be iterated is streamed from an async iterator', async () => {
		const callable = Object.assign(() => {}, { [Symbol.iterator]: items })
		const chunks = []
		for await (const chunk of new Encoder({ useRecords: false }).encodeAsAsyncIterable((async function* () { yield callable })())) chunks.push(Buffer.from(chunk))
		assert.deepEqual(decode(Buffer.concat(chunks)), [[{ a: 1 }]])
	})
})
