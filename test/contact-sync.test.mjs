import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { processSyncAction } from '@whiskeysockets/baileys/lib/Utils/chat-utils.js'

function contactSyncAction(id, contactAction) {
  return {
    index: ['contact', id, 'message-id', '0'],
    syncAction: { value: { contactAction } },
  }
}

test('contact sync emits a phone JID, name, and supplied LID', () => {
  const ev = new EventEmitter()
  let contacts
  ev.on('contacts.upsert', value => { contacts = value })

  processSyncAction(
    contactSyncAction('15551234567@s.whatsapp.net', {
      fullName: 'Example Contact',
      lidJid: '987654321@lid',
    }),
    ev,
    undefined,
    undefined,
  )

  assert.deepEqual(contacts, [{
    id: '15551234567@s.whatsapp.net',
    name: 'Example Contact',
    lid: '987654321@lid',
  }])

  processSyncAction(
    contactSyncAction('15551234567@s.whatsapp.net', { fullName: 'Updated Contact' }),
    ev,
  )
  assert.deepEqual(contacts, [{
    id: '15551234567@s.whatsapp.net',
    name: 'Updated Contact',
  }])
})
