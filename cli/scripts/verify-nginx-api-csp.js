// Standalone verification of nginx /api/ CSP header isolation. Run: node cli/scripts/verify-nginx-api-csp.js
import { applyNginxPatches, CSP_POLICY, renderNginxConf } from '../src/steps/nginx.js'

let failures = 0
let count = 0
function check(label, actual, expected) {
  count++
  const pass = JSON.stringify(actual) === JSON.stringify(expected)
  if (!pass) failures++
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${label}${pass ? '' : ` -> got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`)
}

function extractBlock(conf, headerRegex) {
  const m = conf.match(headerRegex)
  if (!m || m.index === undefined) return null
  const start = m.index + m[0].length - 1 // position of '{'
  let depth = 0
  for (let i = start; i < conf.length; i++) {
    if (conf[i] === '{') depth++
    else if (conf[i] === '}') {
      depth--
      if (depth === 0) return conf.slice(m.index, i + 1)
    }
  }
  return null
}

const conf = renderNginxConf({
  domain: 'example.com',
  apiPort: 4000,
  frontendDist: '/var/www/dist',
  uploadsDir: '/var/www/uploads',
  tls: {
    certPath: '/etc/ssl/fullchain.pem',
    keyPath: '/etc/ssl/privkey.pem',
  },
  nginxSupportsHttp2Directive: true,
})

const apiBlock = extractBlock(conf, /location\s+\/api\/\s*\{/)
check('location /api/ block exists', apiBlock !== null, true)

const requiredHeaders = [
  'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains; preload" always;',
  'add_header X-Content-Type-Options "nosniff" always;',
  'add_header X-Frame-Options "DENY" always;',
  'add_header Referrer-Policy "strict-origin-when-cross-origin" always;',
  'add_header Permissions-Policy "geolocation=(), microphone=(), camera=()" always;',
]

for (const header of requiredHeaders) {
  check(`location /api/ contains ${header.split(' ')[1]}`, Boolean(apiBlock && apiBlock.includes(header)), true)
}

check(
  'location /api/ does not emit add_header Content-Security-Policy',
  Boolean(apiBlock && /add_header\s+Content-Security-Policy\b/.test(apiBlock)),
  false,
)

const cspDirective = `add_header Content-Security-Policy "${CSP_POLICY}" always;`
const spaBlock = extractBlock(conf, /location\s+\/\s*\{/)
check('location / block exists', spaBlock !== null, true)
check('location / still emits static Content-Security-Policy', Boolean(spaBlock && spaBlock.includes(cspDirective)), true)

// Count occurrences of the static CSP directive: once at TLS server level, once in location /
const cspMatches = conf.split(cspDirective).length - 1
check('server block and location / both emit static Content-Security-Policy', cspMatches, 2)

// applyNginxPatches tests
const expectedPatchName = 'explicitly set non-CSP security headers on /api/ so Express owns API CSP'

// 1) Fresh renderNginxConf output is a no-op
const freshResult = applyNginxPatches(conf)
check('applyNginxPatches on fresh renderNginxConf is a no-op', freshResult.applied, [])
check('applyNginxPatches on fresh renderNginxConf leaves text unchanged', freshResult.patched === conf, true)

// 2) Legacy config (location /api/ without add_header directives) gets patched
const legacyConf = conf.replace(
  /location \/api\/ \{([^}]*)\}/,
  (_, body) => `location /api/ {${body.replace(/^\s*add_header\b.*$/gm, '')}}`,
)
const legacyApiBefore = extractBlock(legacyConf, /location\s+\/api\/\s*\{/)
check('legacy location /api/ initially has no add_header', Boolean(legacyApiBefore && legacyApiBefore.includes('add_header ')), false)

const patchedResult = applyNginxPatches(legacyConf)
check('applyNginxPatches reports the /api/ security header patch in applied', patchedResult.applied, [expectedPatchName])
const patchedApiBlock = extractBlock(patchedResult.patched, /location\s+\/api\/\s*\{/)
for (const header of requiredHeaders) {
  check(`patched location /api/ contains ${header.split(' ')[1]}`, Boolean(patchedApiBlock && patchedApiBlock.includes(header)), true)
}
check(
  'patched location /api/ does not emit add_header Content-Security-Policy',
  Boolean(patchedApiBlock && /add_header\s+Content-Security-Policy\b/.test(patchedApiBlock)),
  false,
)

// 3) Idempotency: running applyNginxPatches a second time is a no-op
const secondPass = applyNginxPatches(patchedResult.patched)
check('applyNginxPatches second pass is idempotent (applied: [])', secondPass.applied, [])
check('applyNginxPatches second pass leaves text unchanged', secondPass.patched === patchedResult.patched, true)

// 4) Custom config without location /api/ anchor is safely skipped
const customConfig = `server {
    listen 443 ssl;
    server_name custom.example.com;
    location / {
        try_files $uri /index.html;
    }
}
`
const missing = []
const customResult = applyNginxPatches(customConfig, {
  onMissingAnchor: (name) => missing.push(name),
})
check('applyNginxPatches leaves custom config without /api/ unchanged', customResult.patched === customConfig, true)
check('applyNginxPatches does not apply /api/ patch when anchor is missing', customResult.applied.includes(expectedPatchName), false)
check('applyNginxPatches invokes onMissingAnchor for /api/ patch', missing.includes(expectedPatchName), true)

console.log(`\n${count - failures}/${count} passed`)
process.exit(failures > 0 ? 1 : 0)
