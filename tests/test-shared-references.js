import { Encoder } from '../encode.js'
import { Decoder } from '../decode.js'
import { DecoderStream, decodeIter } from '../node-index.js'
import { assert } from 'chai'

const options = { structuredClone: true, useRecords: false }

// The reference ids (tag 28/29) of each item start at 0, since each encode() call numbers its own values.
const cyclicItem = (name) => {
	const item = { name }
	item.self = item
	return item
}

const readStream = (chunks) => new Promise((resolve, reject) => {
	const stream = new DecoderStream({ ...options })
	const values = []
	stream.on('data', (value) => values.push(value))
	stream.on('error', reject)
	stream.on('end', () => resolve(values))
	for (const chunk of chunks) stream.write(chunk)
	stream.end()
})

suite('CBOR shared references in a sequence', function () {
	const encoder = new Encoder(options)
	const items = ['first', 'second', 'third'].map((name) => Buffer.from(encoder.encode(cyclicItem(name))))
	const sequence = Buffer.concat(items)

	const check = (values) => {
		assert.deepEqual(values.map((value) => value.name), ['first', 'second', 'third'])
		for (const value of values) assert.strictEqual(value.self, value)
	}

	test('decodeMultiple keeps references inside each item', () => {
		check(new Decoder(options).decodeMultiple(sequence))
	})

	test('decodeMultiple with a callback keeps references inside each item', () => {
		const values = []
		new Decoder(options).decodeMultiple(sequence, (value) => { values.push(value) })
		check(values)
	})

	test('decodeIter keeps references inside each item', () => {
		check([...decodeIter([sequence], { ...options })])
	})

	test('DecoderStream keeps references inside each item, for every split point', async () => {
		check(await readStream([sequence]))
		for (let i = 1; i < sequence.length; i++) {
			check(await readStream([sequence.subarray(0, i), sequence.subarray(i)]))
		}
	})

	test('DecoderStream waits for a reference id at every split point', async () => {
		// Other encoders write ids above 23 in one extra byte, so a chunk can end at d8 1d 18 | 18:
		// [[28({ "id": 0 }), ... 28({ "id": 29 })], [29(0), ... 29(29)]]
		const uint = (id) => id < 24 ? [id] : [0x18, id]
		const ids = Array.from({ length: 30 }, (_, id) => id)
		const source = Buffer.from([
			0x82,
			0x98, ids.length, ...ids.flatMap((id) => [0xd8, 28, 0xa1, 0x62, 0x69, 0x64, ...uint(id)]),
			0x98, ids.length, ...ids.flatMap((id) => [0xd8, 29, ...uint(id)])
		])
		for (let i = 1; i < source.length; i++) {
			const [[shared, again]] = await readStream([source.subarray(0, i), source.subarray(i)])
			assert.deepEqual(shared.map((entry) => entry.id), ids)
			again.forEach((entry, id) => assert.strictEqual(entry, shared[id]))
		}
	})
})
