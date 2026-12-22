import {expect,test,jest,beforeEach,afterEach} from 'bun:test'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import path from 'node:path'
import {memo} from 'react'
import {set,getState,PaneProvider} from '../state.ts'
import {usePacedBlocks,usePacedAssistant,PACE_MS} from './store.ts'
import {emptyThreadState,type Block} from '../../../../packages/koko-client/src/transcript.ts'
const entry=createRequire(import.meta.url).resolve('@gpuix/react')
const {createRoot,flushSync}=await import(pathToFileURL(path.join(path.dirname(entry),'reconciler/reconciler.js')).href)

type Assistant=Extract<Block,{kind:'assistant'}>
const rootOrigin={kind:'root'} as const
const assistant=(text:string,extra:Partial<Assistant>={}):Assistant=>({kind:'assistant',id:'stream#0',messageId:'stream',segment:0,turnId:'turn',at:'now',seq:10001,origin:rootOrigin,text,thinking:'',complete:false,...extra})
const toolSuffix=(count:number):Block[]=>Array.from({length:count},(_,i)=>({kind:'tool',id:`tool-${i}`,turnId:'turn',at:'now',seq:20000+i,origin:rootOrigin,call:{} as never,stream:'',output:null,isError:false,complete:true}))
const renderer=()=>({applyBatch(){return[]},setWindowKeyEvents(){},setWindowSelectionChange(){}})
beforeEach(() => { jest.useFakeTimers() })
afterEach(() => { jest.useRealTimers() })
const advancePace=()=>flushSync(()=>{jest.advanceTimersByTime(PACE_MS)})

test('paced text updates only the live row, keeps frozen panes and exact completion',()=>{
  let parent=0,live=0,frozen='',visible=''
  const first:Assistant={kind:'assistant',id:'stream#0',messageId:'stream',segment:0,turnId:'turn',at:'now',seq:10001,origin:{kind:'root'},text:'Readable prefix ',thinking:'',complete:false}
  const history=Array.from({length:3000},(_,i):Block=>({kind:'notice',id:String(i),turnId:String(i),seq:i,at:'now',level:'info',text:'settled'}))
  set({selectedId:'stream-thread',open:{...emptyThreadState(),loaded:true,blocks:[...history,first]}})
  const snapshot=getState()
  const root=createRoot(renderer())
  const Row=memo(function Row({block}:{block:typeof first}){visible=usePacedAssistant(block).text;live++;return <text>{visible}</text>})
  function Parent(){parent++;const blocks=usePacedBlocks();return <Row block={blocks.at(-1) as typeof first}/>}
  function Frozen(){frozen=usePacedAssistant(first).text;return null}

  try {
    flushSync(()=>root.render(<><Parent/><PaneProvider id="captured" snapshot={snapshot}><Frozen/></PaneProvider></>));advancePace()
    const parents=parent,rows=live
    for(let n=0;n<4;n++) {
      const next={...first,text:first.text+'漢字 🌿 '.repeat(n+1)}
      flushSync(()=>set({open:{...getState().open,blocks:[...history,next]}}));advancePace()
      expect(visible).toBe(next.text)
    }
    expect(parent).toBe(parents);expect(live).toBeGreaterThan(rows);expect(frozen).toBe(first.text)
    const final={...first,text:'Exact final 🌿 é 漢字',complete:true}
    flushSync(()=>set({open:{...getState().open,blocks:[...history,final]}}));advancePace()
    expect(visible).toBe(final.text);expect(parent).toBeGreaterThan(parents)
  }finally{flushSync(()=>root.unmount());set({selectedId:null,open:emptyThreadState()})}
})

test('paced assistant skips block scans during a burst and reuses the immediate read',()=>{
  const suffix=240,suffixBlocks=toolSuffix(suffix),first=assistant('seed')
  let reads=0
  const wrap=(blocks:Block[])=>new Proxy(blocks,{get(target,prop,receiver){if(typeof prop==='string'&&/^\d+$/.test(prop))reads++;return Reflect.get(target,prop,receiver)}}) as Block[]
  let commits=0,visible=''
  set({selectedId:'stream-thread',open:{...emptyThreadState(),loaded:true,blocks:wrap([first,...suffixBlocks])}})
  const root=createRoot(renderer())
  const Row=memo(function Row({block}:{block:Assistant}){visible=usePacedAssistant(block).text;commits++;return <text>{visible}</text>})
  const write=(text:string)=>set({open:{...getState().open,blocks:wrap([assistant(text),...suffixBlocks])}})
  try {
    flushSync(()=>root.render(<Row block={first}/>));advancePace()
    reads=0;const commitsBeforeImmediate=commits
    flushSync(()=>write('immediate'))
    expect(visible).toBe('immediate')
    expect(commits-commitsBeforeImmediate).toBe(1)
    expect(reads).toBeLessThanOrEqual(suffix+1)

    reads=0;const commitsBeforeBurst=commits
    for(let n=1;n<=20;n++)write(`burst ${n}`)
    flushSync(()=>{})
    expect(visible).toBe('immediate')
    expect(commits-commitsBeforeBurst).toBe(0)
    expect(reads).toBeLessThanOrEqual(suffix+1)

    advancePace()
    expect(visible).toBe('burst 20')
    expect(commits-commitsBeforeBurst).toBe(1)
    expect(reads).toBeLessThanOrEqual(2*(suffix+1))
  }finally{flushSync(()=>root.unmount());set({selectedId:null,open:emptyThreadState()})}
})

test('paced transcript and live row commit once per paced tick with no duplicate flush',()=>{
  const suffix=240,suffixBlocks=toolSuffix(suffix),first=assistant('seed text ')
  const history=Array.from({length:500},(_,i):Block=>({kind:'notice',id:String(i),turnId:String(i),seq:i,at:'now',level:'info',text:'settled'}))
  let reads=0
  const wrap=(blocks:Block[])=>new Proxy(blocks,{get(target,prop,receiver){if(typeof prop==='string'&&/^\d+$/.test(prop))reads++;return Reflect.get(target,prop,receiver)}}) as Block[]
  let parent=0,row=0,visible=''
  set({selectedId:'stream-thread',open:{...emptyThreadState(),loaded:true,blocks:[...history,first,...suffixBlocks]}})
  const root=createRoot(renderer())
  const Row=memo(function Row({block}:{block:Assistant}){visible=usePacedAssistant(block).text;row++;return <text>{visible}</text>})
  function Parent(){parent++;const blocks=usePacedBlocks();return <Row block={blocks.find(b=>b.kind==='assistant') as Assistant}/>}
  const write=(text:string)=>set({open:{...getState().open,blocks:wrap([...history,assistant(text),...suffixBlocks])}})
  try {
    flushSync(()=>root.render(<Parent/>));advancePace()
    let parents=parent,rows=row
    flushSync(()=>write('first text '))
    expect(visible).toBe('first text ')
    expect(parent-parents).toBe(0);expect(row-rows).toBe(1)

    reads=0;parents=parent;rows=row
    for(let n=1;n<=20;n++)write(`burst text ${n} `)
    flushSync(()=>{})
    expect(visible).toBe('first text ')
    expect(parent-parents).toBe(0);expect(row-rows).toBe(0)
    expect(reads).toBeLessThanOrEqual(suffix+1)

    advancePace()
    expect(visible).toBe('burst text 20 ')
    expect(parent-parents).toBe(0);expect(row-rows).toBe(1)
    const blocks=history.length+1+suffix
    expect(reads).toBeLessThanOrEqual(2*(suffix+1)+blocks)
  }finally{flushSync(()=>root.unmount());set({selectedId:null,open:emptyThreadState()})}
})

test('paced assistant switches, completes and frozen panes stay exact',()=>{
  const suffix=toolSuffix(40)
  const a=assistant('a seed '),b=assistant('b seed ',{id:'stream#1',messageId:'stream-b',turnId:'turn-b'})
  let visible='',frozen=''
  set({selectedId:'stream-thread',open:{...emptyThreadState(),loaded:true,blocks:[a,...suffix]}})
  const snapshot=getState()
  const root=createRoot(renderer())
  const Row=memo(function Row({block}:{block:Assistant}){visible=usePacedAssistant(block).text;return <text>{visible}</text>})
  function Frozen(){frozen=usePacedAssistant(a).text;return null}
  const put=(blocks:Block[],selectedId='stream-thread')=>set({selectedId,open:{...getState().open,blocks}})
  const tree=(block:Assistant)=><><Row block={block}/><PaneProvider id="captured" snapshot={snapshot}><Frozen/></PaneProvider></>
  try {
    flushSync(()=>root.render(tree(a)));advancePace()
    flushSync(()=>put([assistant('a first '),...suffix]))
    put([assistant('a burst '),...suffix]);flushSync(()=>{})
    expect(visible).toBe('a first ')

    put([b,...suffix],'other-thread');flushSync(()=>root.render(tree(b)));advancePace()
    expect(visible).toBe(b.text);expect(frozen).toBe(a.text)

    flushSync(()=>put([{...b,text:'b first '},...suffix],'other-thread'))
    put([{...b,text:'b burst '},...suffix],'other-thread');flushSync(()=>{})
    expect(visible).toBe('b first ')
    const done={...b,text:'b exact final ',complete:true}
    put([done,...suffix],'other-thread');flushSync(()=>root.render(tree(done)))
    expect(visible).toBe(done.text)
    advancePace()
    expect(visible).toBe(done.text);expect(frozen).toBe(a.text)
  }finally{flushSync(()=>root.unmount());set({selectedId:null,open:emptyThreadState()})}
})
