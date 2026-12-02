// Run from client with an isolated PostgreSQL cluster and permission to pause
// its backend process: pg_virtualenv node test/api-ready-stalled.integration.cjs
const assert=require('node:assert/strict')
const net=require('node:net')
const fs=require('node:fs')
const {spawn,execFileSync}=require('node:child_process')
const {once}=require('node:events')
const {setTimeout:delay}=require('node:timers/promises')
const path=require('node:path')
const readiness = path.resolve(__dirname, '../src/api/readiness.ts')
const endpoint = `
  const app = require('express')()
  const readiness = require(process.argv[1]).createReadinessCheck()
  const check = typeof readiness === 'function' ? readiness : readiness.check
  app.get('/api/health', (_req, res) => res.json({status:'ok'}))
  app.get('/api/ready', async (_req, res) => {
    res.status((await check()) ? 200 : 503).end()
  })
  const server = app.listen(0, '127.0.0.1', () => process.send(server.address().port))
  if (readiness.stop) server.once('close', readiness.stop)
  process.on('message', () => server.close(() => process.send('closed')))
`
const pg=Number(process.env.PGPORT)
function sql(q){return execFileSync('psql',['-X','-Atc',q],{encoding:'utf8'}).trim()}
async function test(){
 let selects=0,armed=false,paused, peak=0, opened=0
 const sockets=new Set()
 const server=net.createServer(client=>{
   const db=net.connect(pg,'127.0.0.1')
   let backendPid
   let frames=Buffer.alloc(0)
   db.on('data',chunk=>{
     if(backendPid) return
     frames=Buffer.concat([frames,chunk])
     while(frames.length>=5){
       const size=1+frames.readUInt32BE(1)
       if(frames.length<size) return
       if(frames[0]===75 && size===13){
         backendPid=frames.readUInt32BE(5)
         return
       }
       frames=frames.subarray(size)
     }
   })
   sockets.add(client)
   opened++
   peak=Math.max(peak,sockets.size)
   client.on('data',buf=>{
     const probes=(buf.toString('latin1').match(/SELECT 1\x00/g)||[]).length
     if(probes&&armed){
       armed=false
       paused=backendPid
       assert.ok(paused>0)
       process.kill(paused,'SIGSTOP')
     }
     selects+=probes
     db.write(buf)
   })
   db.pipe(client)
   client.on('error',()=>db.destroy())
   db.on('error',()=>client.destroy())
   client.on('close',()=>{sockets.delete(client);db.destroy()})
   db.on('close',()=>client.destroy())
 })
 server.listen(0,'127.0.0.1')
 await once(server,'listening')
 const u=new URL('postgresql://127.0.0.1/')
 u.port=server.address().port
 u.username=process.env.PGUSER
 u.password=process.env.PGPASSWORD
 u.pathname='/'+process.env.PGDATABASE
 u.search='?sslmode=disable&connection_limit=1&statement_cache_size=0'
 const child=spawn(process.execPath,['-r','tsx/cjs','-e',endpoint,readiness],{
   cwd:path.resolve(__dirname,'..'),
   env:{...process.env,DATABASE_URL:u.href},
   stdio:['ignore','ignore','pipe','ipc'],
 })
 let stderr=''
 child.stderr.on('data',b=>{stderr+=b})
 try {
  const port=await Promise.race([once(child,'message').then(x=>x[0]),once(child,'exit').then(x=>{throw Error('API startup failed '+x[0])}),delay(35000).then(()=>{throw Error('API startup timeout')})])
  const request=async(route='ready')=>{
    const start=Date.now()
    const res=await fetch('http://127.0.0.1:'+port+'/api/'+route,{signal:AbortSignal.timeout(7000)})
    await res.arrayBuffer()
    return [res.status,Date.now()-start]
  }
  const waitForReady = async () => {
    const statuses = []
    const deadline = Date.now() + 12_000
    do {
      statuses.push((await request())[0])
      if (statuses.at(-1) === 200) return statuses
      await delay(200)
    } while (Date.now() < deadline)
    assert.fail(`Readiness never returned 200: ${statuses.join(', ')}`)
  }

  const startup = await waitForReady()
  const warmedConnections = opened
  for (let i = 0; i < 3; i++) assert.equal((await request())[0], 200, 'a warmed probe should stay ready')
  assert.equal(opened, warmedConnections, 'healthy probes should reuse one connection')
  assert.equal(startup[0], 503, 'startup without a connected worker should return 503')
  assert.equal(sockets.size, 1)

  const count = selects
  armed = true
  const first = await Promise.all(Array.from({length:8}, () => request()))
  assert.ok(first.every(([code, ms]) => code === 503 && ms >= 1700 && ms < 5000), JSON.stringify(first))
  assert.ok(paused)
  assert.equal(selects - count, 1)
  for (let i = 0; i < 20 && sockets.size > 0; i++) await delay(50)
  assert.equal(sockets.size, 0, 'timed-out frontend socket still open')

  const recovery = await waitForReady()
  assert.match(fs.readFileSync('/proc/' + paused + '/status', 'utf8'), /^State:\s+T/m)
  assert.equal(opened, warmedConnections + 1)
  assert.equal(selects - count, 2)
  assert.equal(peak, 1)
  assert.equal((await request('health'))[0], 200)
  assert.equal(child.exitCode, null)
  console.log(JSON.stringify({pid:child.pid,startup,recovery,probeCount:selects-count,peakClientSockets:peak}))

  process.kill(paused, 'SIGCONT')
  paused = undefined
  const closed = once(child, 'message')
  child.send('stop')
  assert.equal((await closed)[0], 'closed')
  for (let i = 0; i < 20 && sockets.size > 0; i++) await delay(50)
  assert.equal(sockets.size, 0, 'API shutdown should close the readiness connection')
  console.log('API shutdown closed the readiness connection.')
 }catch(e){
  console.error(stderr.split('\n').filter(l=>!l.includes('://')).slice(0,15).join('\n'));throw e
 }finally{
  if(paused) process.kill(paused,'SIGCONT')
  child.kill()
  for(const c of sockets) c.destroy()
  server.close()
 }
}
;(async()=>{
  assert.match(sql('SHOW hba_file'), /\/regress[^/]*\/pg_hba\.conf$/)
  console.log('PostgreSQL '+sql('SHOW server_version'))
  await test()
  process.exit(0)
})().catch(e=>{console.error(e);process.exit(1)})
