import { Decoder, DecoderStream, Encoder } from '../node-index.js'
import { assert } from 'chai'

suite('CBOR sequence that ends inside a string', function () {
	const options = { useRecords: false }
	const encoder = new Encoder(options)
	const items = Array.from({ length: 5 }, (_, id) => ({ id, text: 'item ' + id + ' ' + 'x'.repeat(40) }))
	const encoded = items.map((item) => Buffer.from(encoder.encode(item)))
	const last = encoded[4]
	const complete = Buffer.concat(encoded.slice(0, 4))

	test('decodeMultiple reports the complete values, for every length of the last item', () => {
		for (let length = 1; length < last.length; length++) {
			let error
			try {
				new Decoder(options).decodeMultiple(Buffer.concat([complete, last.subarray(0, length)]))
			} catch (e) {
				error = e
			}
			assert.isTrue(error?.incomplete, 'length ' + length)
			assert.deepEqual(error.values, items.slice(0, 4), 'length ' + length)
			assert.strictEqual(error.lastPosition, complete.length)
		}
	})

	test('DecoderStream emits the complete values without waiting for the next chunk', async () => {
		const stream = new DecoderStream({ ...options })
		const values = []
		stream.on('data', (value) => values.push(value))
		const split = last.length - 10
		stream.write(Buffer.concat([complete, last.subarray(0, split)]))
		await new Promise((resolve) => setImmediate(resolve))
		assert.deepEqual(values, items.slice(0, 4))
		stream.end(last.subarray(split))
		await new Promise((resolve, reject) => stream.on('end', resolve).on('error', reject))
		assert.deepEqual(values, items)
	})
})
