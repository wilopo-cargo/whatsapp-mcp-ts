import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { downloadPublicImage, parsePublicImageUrl } from '../src/public-image.ts'

const originalFetch = globalThis.fetch
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkioAAAAASUVORK5CYII=', 'base64')
afterEach(() => { globalThis.fetch = originalFetch })

function response(body, status = 200, headers = {}) {
  return new Response(body, { status, headers })
}

test('Drive link preserves resourcekey and follows an allowed redirect', async () => {
  const url = parsePublicImageUrl('https://drive.google.com/file/d/file_123/view?resourcekey=secret&usp=sharing')
  assert.equal(url.href, 'https://drive.usercontent.google.com/download?id=file_123&export=download&resourcekey=secret')
  const calls = []
  globalThis.fetch = async (target, options) => {
    calls.push([String(target), options.redirect])
    return calls.length === 1
      ? response(null, 302, { location: 'https://storage.googleapis.com/bucket/image' })
      : response(png, 200, { 'content-type': 'application/octet-stream' })
  }
  const result = await downloadPublicImage(url)
  assert.deepEqual(calls, [
    [url.href, 'manual'],
    ['https://storage.googleapis.com/bucket/image', 'manual'],
  ])
  assert.equal(result.mimetype, 'image/png')
  assert.deepEqual(result.image, png)
})

test('GCS URL remains supported', async () => {
  globalThis.fetch = async () => response(png)
  const result = await downloadPublicImage(parsePublicImageUrl('https://storage.googleapis.com/bucket/image'))
  assert.equal(result.mimetype, 'image/png')
})

test('rejects sign-in and warning HTML', async () => {
  globalThis.fetch = async () => response(Buffer.from('<html>Sign in to continue</html>', 'utf8'), 200, { 'content-type': 'text/html' })
  await assert.rejects(downloadPublicImage(parsePublicImageUrl('https://drive.google.com/open?id=abc')), /not a supported image/)
})

test('caps chunked bodies without Content-Length', async () => {
  globalThis.fetch = async () => response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(3 * 1024 * 1024))
      controller.enqueue(new Uint8Array(3 * 1024 * 1024))
      controller.close()
    },
  }))
  await assert.rejects(downloadPublicImage(parsePublicImageUrl('https://storage.googleapis.com/bucket/image')), /5 MiB/)
})

test('blocks a redirect to a non-Google host before fetching it', async () => {
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return response(null, 302, { location: 'https://attacker.example/image' })
  }
  await assert.rejects(downloadPublicImage(parsePublicImageUrl('https://drive.google.com/open?id=abc')), /non-allowed host/)
  assert.equal(calls, 1)
})
