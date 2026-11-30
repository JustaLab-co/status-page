// Controlled failure for the Slack alerts. Runs Gatus on a copy of config.yaml
// where every check probes a local sink that always fails, and the Slack
// webhook is that same sink. Every real check then fires its real alert, with
// no traffic to production and no real webhook. Fails unless each payload is
// JAW branded, has its own impact text, ends with the status page link and
// reports the check's threshold.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'

interface Endpoint {
  name: string
  group: string
  url: string
  interval: string
  alerts?: { 'failure-threshold'?: number }[]
}

interface Config {
  storage: unknown
  endpoints: Endpoint[]
  alerting: {
    slack: { 'webhook-url': string; 'default-alert': { 'failure-threshold': number; description: string } }
  }
}

interface Payload {
  attachments: { title: string; text: string }[]
}

const STATUS_PAGE = 'https://health.jaw.id'
// Owner decisions the config must keep.
const PAYMASTER = 'Core services/Paymaster'
const PAYMASTER_THRESHOLD = 2
const REQUIRED = [PAYMASTER, 'ENS resolution/Batch resolution']
const TIMEOUT_MS = 60_000
const container = 'status-page-alert-test'

const configText = readFileSync('../config.yaml', 'utf8')
const config = parse(configText, { merge: true }) as Config
const compose = parse(readFileSync('../docker-compose.local.yml', 'utf8')) as {
  services: { gatus: { image: string } }
}

const received = new Map<string, Payload>()
const sink = createServer((req, res) => {
  if (req.url !== '/slack') {
    res.writeHead(503).end()
    return
  }
  let body = ''
  req.on('data', (chunk: Buffer) => (body += chunk.toString()))
  req.on('end', () => {
    const payload = JSON.parse(body) as Payload
    const name = /\*(.+?)\*/.exec(payload.attachments[0]?.text ?? '')?.[1]
    if (name) received.set(name, payload)
    res.end()
  })
})
await new Promise<void>((resolve) => sink.listen(0, resolve))
const sinkUrl = `http://host.docker.internal:${(sink.address() as AddressInfo).port}`

for (const endpoint of config.endpoints) {
  endpoint.url = `${sinkUrl}/down`
  endpoint.interval = '1s'
}
config.alerting.slack['webhook-url'] = `${sinkUrl}/slack`
config.storage = { type: 'memory' }

const dir = mkdtempSync(join(tmpdir(), 'alert-test-'))
writeFileSync(join(dir, 'config.yaml'), stringify(config))

// Placeholders for the ${VARS} the config still reads, so no real .env is used.
const vars = new Set([...configText.matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]))
const env = [...vars].flatMap((name) => ['-e', `${name}=placeholder`])

// A cancelled run can leave the container behind.
execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' })
execFileSync('docker', [
  'run', '-d', '--name', container,
  '--add-host', 'host.docker.internal:host-gateway',
  '-v', `${dir}/config.yaml:/config/config.yaml:ro`,
  ...env,
  compose.services.gatus.image,
], { stdio: ['ignore', 'ignore', 'inherit'] })

const inspect = (format: string) =>
  execFileSync('docker', ['inspect', '-f', format, container], { encoding: 'utf8' }).trim()

// No --rm, so a Gatus that refuses the config or crashes keeps its logs until
// the finally block removes it.
try {
  const deadline = Date.now() + TIMEOUT_MS
  while (received.size < config.endpoints.length && Date.now() < deadline && inspect('{{.State.Running}}') === 'true') {
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  if (received.size < config.endpoints.length) {
    console.error(`Gatus container is ${inspect('{{.State.Status}} (exit code {{.State.ExitCode}})')}. Last 100 log lines:`)
    execFileSync('docker', ['logs', '--tail', '100', container], { stdio: ['ignore', 2, 2] })
  }
} finally {
  execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' })
  sink.close()
}

const defaults = config.alerting.slack['default-alert']
const names = config.endpoints.map((endpoint) => `${endpoint.group}/${endpoint.name}`)
const failures = REQUIRED.filter((name) => !names.includes(name)).map((name) => `${name}: check is gone`)
for (const endpoint of config.endpoints) {
  const name = `${endpoint.group}/${endpoint.name}`
  const attachment = received.get(name)?.attachments[0]
  if (!attachment) {
    failures.push(`${name}: no alert`)
    continue
  }
  console.log(`${attachment.title} | ${attachment.text.replaceAll('\n', ' ')}`)
  const threshold = name === PAYMASTER
    ? PAYMASTER_THRESHOLD
    : endpoint.alerts?.[0]?.['failure-threshold'] ?? defaults['failure-threshold']
  if (attachment.title !== 'JAW status') failures.push(`${name}: title is "${attachment.title}"`)
  if (!attachment.text.endsWith(`Status: ${STATUS_PAGE}`)) failures.push(`${name}: does not end with the ${STATUS_PAGE} link`)
  if (attachment.text.includes(defaults.description)) failures.push(`${name}: no impact text of its own`)
  if (/justaname/i.test(attachment.text)) failures.push(`${name}: still says JustaName`)
  if (!attachment.text.includes(`failed ${threshold} time(s)`)) failures.push(`${name}: threshold is not ${threshold}`)
}

if (failures.length > 0) {
  console.error(failures.join('\n'))
  process.exit(1)
}
console.log(`${received.size} alerts, all JAW branded with a link to ${STATUS_PAGE}`)
