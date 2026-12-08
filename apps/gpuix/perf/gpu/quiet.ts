import { writeFileSync, unlinkSync, readdirSync, readFileSync, existsSync } from 'node:fs'
const lane='perf-gpu', marker=`/tmp/koko-gpuix-quiet.${lane}`
const order='/tmp/koko-gpuix-quiet-order'
const screenScript='/Users/mymac/projects/ade-gpuix-scratch/screen-state.swift'
function ready(){const result=Bun.spawnSync(['swift',screenScript],{stdout:'pipe',stderr:'pipe'});const raw=result.stdout.toString();return result.exitCode===0&&/locked:\s*(?:0|nil)\b/.test(raw)&&/displayAsleep:\s*(?:false|0)\b/.test(raw)}
function queue(remove=false) {
 const result=Bun.spawnSync(['python3','-c',
  'from pathlib import Path;import sys\np=Path(sys.argv[1]);lane=sys.argv[2];lines=p.read_text().splitlines() if p.exists() else []\nlines=[x for x in lines if x and x!=lane] if sys.argv[3]=="remove" else lines+([] if lane in lines else [lane])\np.write_text("".join(x+chr(10) for x in lines))',
  order,lane,remove?'remove':'append'])
 if(result.exitCode)throw Error(result.stderr.toString())
}
let child: ReturnType<typeof Bun.spawn> | undefined
let awake: ReturnType<typeof Bun.spawn> | undefined
let ownsMarker=false, stopping=false
const stop=()=>{
 if(stopping)return
 stopping=true
 if(child)child.kill('SIGTERM')
 else {queue(true);process.exit(130)}
}
process.once('SIGINT',stop);process.once('SIGTERM',stop)
let deadline: ReturnType<typeof setTimeout> | undefined
queue()
try {
 for(;;){
  if((existsSync(order)?readFileSync(order,'utf8').split('\n').filter(Boolean)[0]:undefined)!==lane || readdirSync('/tmp').some(name=>['koko-gpuix-native-build.','koko-gpuix-build-next.','koko-gpuix-quiet.','koko-gpuix-quiet-next.'].some(prefix=>name.startsWith(prefix)))){await Bun.sleep(500);continue}
  if(!ready()){await Bun.sleep(60000);continue}
  break
 }
 writeFileSync(marker,`${lane} start=${new Date().toISOString()} expected_end=${new Date(Date.now()+25*60_000).toISOString()}\n`)
 ownsMarker=true
 // Process-local NSEvents do not reset macOS's display-idle timer. A sleeping
 // display can keep the retained tree active while no Metal frames submit.
 awake=Bun.spawn(['/usr/bin/caffeinate','-d','-i','-u','-w',String(process.pid),'-t','1500'],{stdout:'ignore',stderr:'ignore'})
 deadline=setTimeout(stop,24*60_000+50_000)
 child=Bun.spawn(process.argv.slice(2),{env:{...process.env,KOKO_BENCH_SCREEN_STATE_SCRIPT:screenScript},stdin:'inherit',stdout:'inherit',stderr:'inherit'})
 process.exitCode=await child.exited
} finally {
 if(deadline)clearTimeout(deadline)
 if(awake){awake.kill();await awake.exited}
 process.off('SIGINT',stop);process.off('SIGTERM',stop)
 if(ownsMarker)unlinkSync(marker)
 queue(true)
}
