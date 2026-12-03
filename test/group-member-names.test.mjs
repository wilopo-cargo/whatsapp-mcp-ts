import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { copyFile, mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

let tempDir
let database

afterEach(async () => {
  database?.closeDatabase()
  database = undefined
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
  tempDir = undefined
})

test('group member names prefer saved contacts and match exact JIDs', async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'whatsapp-roster-'))
  const srcDir = path.join(tempDir, 'src')
  await mkdir(srcDir)
  await copyFile(new URL('../src/database.ts', import.meta.url), path.join(srcDir, 'database.ts'))
  database = await import(pathToFileURL(path.join(srcDir, 'database.ts')).href)
  database.initializeDatabase()

  database.storeSavedContactNames(
    ['quiet@s.whatsapp.net', 'contact@s.whatsapp.net', 'overlap@s.whatsapp.net'],
    '  Address book  ',
  )
  for (const [id, sender, name, timestamp] of [
    ['old', 'member@s.whatsapp.net', 'Old name', '2026-01-01T00:00:00.000Z'],
    ['new', 'member@s.whatsapp.net', 'Latest name', '2026-01-02T00:00:00.000Z'],
    ['lid', '123@lid', 'LID name', '2026-01-03T00:00:00.000Z'],
    ['overlap', 'overlap@s.whatsapp.net', 'Display name', '2026-01-04T00:00:00.000Z'],
    ['blank', 'member@s.whatsapp.net', '  ', '2026-01-05T00:00:00.000Z'],
  ]) {
    database.storeMessage({
      id,
      chat_jid: 'group@g.us',
      sender,
      sender_name: name,
      content: '',
      timestamp: new Date(timestamp),
      is_from_me: false,
    })
  }

  assert.deepEqual(
    [...database.lookupGroupMemberNames([
      'contact@s.whatsapp.net',
      'quiet@s.whatsapp.net',
      'member@s.whatsapp.net',
      'overlap@s.whatsapp.net',
      '123@s.whatsapp.net',
      '123@lid',
      'unknown@s.whatsapp.net',
    ])],
    [
      ['contact@s.whatsapp.net', { name: 'Address book', source: 'saved_contact' }],
      ['quiet@s.whatsapp.net', { name: 'Address book', source: 'saved_contact' }],
      ['member@s.whatsapp.net', { name: 'Latest name', source: 'message' }],
      ['overlap@s.whatsapp.net', { name: 'Address book', source: 'saved_contact' }],
      ['123@lid', { name: 'LID name', source: 'message' }],
    ],
  )
  assert.deepEqual(database.getChats(20).map(({ jid }) => jid), ['group@g.us'])
})

test('phone JID mappings persist per account and never infer LIDs', async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'whatsapp-roster-'))
  const srcDir = path.join(tempDir, 'src')
  await mkdir(srcDir)
  await copyFile(new URL('../src/database.ts', import.meta.url), path.join(srcDir, 'database.ts'))
  database = await import(pathToFileURL(path.join(srcDir, 'database.ts')).href)
  database.initializeDatabase()

  database.storePhoneJidMapping('account-a', '123@lid', '123@s.whatsapp.net')
  assert.deepEqual([...database.lookupRosterPhoneJids('account-a', [
    '123@lid', '456@lid', '123@s.whatsapp.net',
  ])], [['123@lid', '123@s.whatsapp.net']])
  assert.deepEqual([...database.lookupRosterPhoneJids('account-b', ['123@lid'])], [])

  database.closeDatabase()
  database = undefined
  database = await import(pathToFileURL(path.join(srcDir, 'database.ts')).href + '?reopen')
  assert.deepEqual([...database.lookupRosterPhoneJids('account-a', ['123@lid'])], [
    ['123@lid', '123@s.whatsapp.net'],
  ])
  assert.deepEqual([...database.lookupRosterPhoneJids('account-b', ['123@lid'])], [])
})
