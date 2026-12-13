import { assert, test } from 'orca/testing'
import { listDevices, parseDevices } from './devices'
import { pickerValue } from './device-picker'

test('devices come from pactl json, without monitors, named by their description', () => {
  const json = JSON.stringify([
    { name: 'alsa_input.usb-Arctis.mono', description: 'Arctis 7+ Mono' },
    { name: 'alsa_output.hdmi.monitor', description: 'Monitor of HDMI' },
    { name: 'bare', description: '' }
  ])
  assert.deepEqual(parseDevices(json), [
    { name: 'alsa_input.usb-Arctis.mono', description: 'Arctis 7+ Mono' },
    { name: 'bare', description: 'bare' }
  ])
  assert.deepEqual(parseDevices('not json'), [])
})

test('away from Linux the lists are empty', async () => {
  assert.deepEqual(await listDevices('darwin'), { inputs: [], outputs: [] })
})

test('a typed partial name stays a choice of its own', () => {
  const devices = [{ name: 'alsa_input.usb-Arctis.mono', description: 'Arctis 7+ Mono' }]
  assert.deepEqual(pickerValue('', devices), { value: '', custom: false })
  assert.deepEqual(pickerValue('alsa_input.usb-Arctis.mono', devices), { value: 'alsa_input.usb-Arctis.mono', custom: false })
  assert.deepEqual(pickerValue('Arctis', devices), { value: 'Arctis', custom: true })
})
