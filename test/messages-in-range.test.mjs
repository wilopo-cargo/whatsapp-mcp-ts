import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { copyFile, mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const tempDir = await mkdtemp(path.join(os.tmpdir(), 'whatsapp-range-'))
await mkdir(path.join(tempDir, 'src'))
await copyFile(new URL('../src/database.ts', import.meta.url), path.join(tempDir, 'src', 'database.ts'))
const database = await import(pathToFileURL(path.join(tempDir, 'src', 'database.ts')).href)
database.initializeDatabase()

after(async () => {
  database.closeDatabase()
  await rm(tempDir, { recursive: true, force: true })
})

for (const [id, chat_jid, timestamp] of [
  ['before', 'a@g.us', '2026-12-06T16:59:59.999Z'],
  ['a1', 'a@g.us', '2026-12-06T17:00:00.000Z'], // 00:00 WIB, inclusive
  ['b1', 'b@g.us', '2026-12-07T01:00:00.000Z'],
  ['a2', 'a@g.us', '2026-12-07T02:00:00.000Z'],
  ['dm', '62811@s.whatsapp.net', '2026-12-07T03:00:00.000Z'],
  ['end', 'b@g.us', '2026-12-07T17:00:00.000Z'], // next 00:00 WIB, exclusive
]) {
  database.storeMessage({ id, chat_jid, content: id, timestamp: new Date(timestamp), is_from_me: false })
}

const since = new Date('2026-12-07T00:00:00+07:00')
const until = new Date('2026-12-08T00:00:00+07:00')
const ids = (r) => r.messages.map((m) => m.id)

test('range is start-inclusive, end-exclusive, groups only by default, ordered by chat then time', () => {
  const r = database.getMessagesInRange(since, until)
  assert.deepEqual(r.chats.map(({ jid, count }) => [jid, count]), [['a@g.us', 2], ['b@g.us', 1]])
  assert.deepEqual(ids(r), ['a1', 'a2', 'b1'])
})

test('pages split the ordered rows while chat counts cover the whole range', () => {
  const p0 = database.getMessagesInRange(since, until, { limit: 2, page: 0 })
  const p1 = database.getMessagesInRange(since, until, { limit: 2, page: 1 })
  assert.deepEqual([...ids(p0), ...ids(p1)], ['a1', 'a2', 'b1'])
  assert.deepEqual(p1.chats, p0.chats)
})

test('one-to-one chats and chat filters', () => {
  assert.deepEqual(ids(database.getMessagesInRange(since, until, { groupsOnly: false })), ['dm', 'a1', 'a2', 'b1'])
  assert.deepEqual(ids(database.getMessagesInRange(since, until, { chatJids: ['b@g.us'] })), ['b1'])
})
