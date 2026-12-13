// 独立诊断，只对照观测结果。退出 0 表示探针运行结束，不表示项目没有问题。
// 在项目根运行 node docs/reviews/audit-2026-12-13/review.mjs；可按下方名字选单项。
// Node 24.24 / 26.4；不访问真实用户目录，不读取项目运行数据。联网自检单独指定 loopback。
// 临时文件写进 .tmp/audit-2026-12-13/，属被忽略目录；探针脚本见同目录 checks/。
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
const tmp = '.tmp/audit-2026-12-13'
if (!fs.existsSync('packages/bot/test/fixtures/synthetic-character/st/synthetic-boyfriend.json')) throw Error('请从项目根执行')
const names = ["recall","correction","desktop","retry","status","relay","conversation","plan","journal","partial","comparison","policy","loopback","graph"]
const selected = process.argv.length>2 ? process.argv.slice(2) : names.filter(x=>x!=='loopback')
fs.mkdirSync(tmp,{recursive:true})
const home = fs.mkdtempSync(path.join(tmp,'probe-'))
const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|TEMP|TMP|SystemRoot|ComSpec|PATHEXT|windir|SystemDrive|NUMBER_OF_PROCESSORS)$/i.test(k)))
Object.assign(env,{TZ:'Asia/Shanghai',HOME:home,USERPROFILE:home,DSH_HOME:home,QQBOT_SOUL_DIR:home})
console.log('Node',process.version)
for(const name of selected){
  if(!names.includes(name))throw Error('unknown probe')
  console.log('\n# '+name)
  const body=fs.readFileSync(path.join(import.meta.dirname,'checks',name+'.mjs'),'utf8')
  const run=spawnSync(process.execPath,['--experimental-vm-modules','--input-type=module'],{
    input:body,encoding:'utf8',timeout:90000,env,maxBuffer:1024*1024
  })
  process.stdout.write(run.stdout||'')
  if(run.status!==0){console.error(run.error||run.stderr);process.exitCode=1}
}
