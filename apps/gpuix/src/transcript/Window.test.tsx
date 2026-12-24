import {test,expect} from 'bun:test'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import path from 'node:path'
import {useEffect,useRef,useState} from 'react'
import type {PublicInstance} from '@gpuix/react'
import {SparseRetention,sparseIndices,useSparseList} from '../kit/sparseList.tsx'
import {TranscriptSlot,useTranscriptRowLease,useTranscriptWindow} from './Window.tsx'
const entry=createRequire(import.meta.url).resolve('@gpuix/react')
const {createRoot,flushSync}=await import(pathToFileURL(path.join(path.dirname(entry),'reconciler/reconciler.js')).href)

test('a large transcript mounts the saved reading position or the tail before the first native observation', () => {
  const keys = Array.from({ length: 10000 }, (_, i) => `turn-${i}`)
  const renderer = { applyBatch: () => [], setWindowKeyEvents() {}, setWindowSelectionChange() {} }
  const root = createRoot(renderer)
  const initial: { start: number; end: number }[] = []
  function List({ anchor }: { anchor: string }) {
    const list = useRef<PublicInstance | null>(null)
    const window = useTranscriptWindow(keys, list, 800, 'large', 0, [], undefined, anchor)
    initial.push(window.range)
    return null
  }
  try {
    flushSync(() => root.render(<List key="tail" anchor={keys.at(-1)!} />))
    expect(initial[0]!.end).toBe(keys.length)
    expect(initial[0]!.start).toBeGreaterThan(9950)
    flushSync(() => root.render(<List key="middle" anchor="turn-5000" />))
    const middle = initial.at(-1)!
    expect(middle.start).toBeLessThanOrEqual(5000)
    expect(middle.end).toBeGreaterThan(5000)
    expect(middle.end - middle.start).toBeLessThan(50)
  } finally { root.unmount() }
})

test('native anchor changes dispose rich bodies, preserve selected/overlay owners with sparse slots',async()=>{
 let anchor=[1,0],selection:string|null=null,token=0,position=0,listId=0
 const targets=new Map<number,unknown>(),observers=new Map<number,(error:null,event:unknown)=>void>(),hosts=new Set<number>(),mounted=new Set<number>()
 const children=new Map<number,Set<number>>(),parents=new Map<number,number>()
 const overlays=new Map<number,(open:boolean)=>void>()
 const renderer={applyBatch(json:string){const destroyed:number[]=[];const drop=(id:number)=>{for(const child of children.get(id)??[])drop(child);children.delete(id);hosts.delete(id);destroyed.push(id)};for(const [op,id,value] of JSON.parse(json)){if(op==='createElement'){hosts.add(id);if(value==='virtual-list')listId=id};if(op==='destroyElement')drop(id);if(op==='appendChild'||op==='insertBefore'){children.get(parents.get(value)!)?.delete(value);parents.set(value,id);if(!children.has(id))children.set(id,new Set());children.get(id)!.add(value)}}return destroyed},setWindowKeyEvents(){},setWindowSelectionChange(){},getSelectedText(){return selection},getListScrollTop(){return anchor},addLayoutObserver(target:unknown,callback:(error:null,event:unknown)=>void){observers.set(++token,callback);targets.set(token,target);return token},removeLayoutObserver(id:number){observers.delete(id);targets.delete(id)},isLayoutObserverActive(id:number){return observers.has(id)}}
 let reportRange: (start: number, end: number) => void = () => {}
 const keys=Array.from({length:3000},(_,i)=>String(i))
 function Body({index}:{index:number}){const[open,setOpen]=useState(false);useTranscriptRowLease(open);useEffect(()=>{mounted.add(index);overlays.set(index,setOpen);return()=>{mounted.delete(index);overlays.delete(index)}},[index]);return <text>{`Body ${index}`}</text>}
 function List() {
  const list = useRef<PublicInstance | null>(null)
  const window = useTranscriptWindow(keys, list, 800, 'test', 0, [], index => { position = index })
  const native = useSparseList(keys, [], 0)
  const indices = sparseIndices(window.range.start, window.range.end, keys.length,
    [...native.retained, ...window.pinned].map(key => native.indices.get(key)!))
  reportRange = window.onRange
  return <SparseRetention.Provider value={native.context}><virtual-list ref={list}>{indices.map(index=>{const key=keys[index]!;return <TranscriptSlot key={key} rowKey={key} height={window.height(key)} mounted={true} measure={window.measure} sync={window.sync}><Body index={index}/></TranscriptSlot>})}</virtual-list></SparseRetention.Provider>}
 const root=createRoot(renderer)
 const settle=async()=>{await Bun.sleep(1);flushSync(()=>{});await Bun.sleep(1)}
 const move=async(index:number,frame:number)=>{anchor=[index+1,0];const entry=[...observers].find(([token])=>targets.get(token)===listId);const callback=entry?.[1];expect(callback).toBeDefined();flushSync(()=>callback!(null,{elementId:1,rect:null,scrollTop:anchor,frame}));await settle()}
 try{
  flushSync(()=>root.render(<List/>));await settle()
  expect(mounted.size).toBeLessThan(40);expect(observers.size).toBeLessThan(40)
  // A scrollbar jump reports its visible range before the layout observer
  // supplies the new anchor. Neither viewport should be empty in between.
  flushSync(() => reportRange(500, 506))
  for (let index = 500; index < 506; index++) expect(mounted.has(index)).toBe(true)
  expect(mounted.has(0)).toBe(true)
  expect(mounted.size).toBeLessThan(40)
  flushSync(() => reportRange(0, 6))
  expect(mounted.has(500)).toBe(false)
  flushSync(() => reportRange(500, 506))
  await move(500,1);expect(position).toBeGreaterThanOrEqual(500);expect(position).toBeLessThan(510);expect(mounted.has(500)).toBe(true);expect(mounted.has(0)).toBe(false)
  flushSync(()=>overlays.get(500)!(true));await settle()
  await move(700,2);expect(mounted.has(500)).toBe(true);expect(mounted.has(700)).toBe(true)
  flushSync(()=>overlays.get(500)!(false));await settle();expect(mounted.has(500)).toBe(false)
  selection='selected code';await move(900,3);expect(mounted.has(700)).toBe(true);expect(mounted.has(900)).toBe(true)
  selection=null;await move(1100,4);expect(mounted.has(700)).toBe(false);expect(mounted.has(900)).toBe(false);expect(mounted.has(1100)).toBe(true)
  expect(mounted.size).toBeLessThan(40);expect(observers.size).toBeLessThan(40)
  expect(hosts.size).toBeLessThan(100)
  // A jump centers the budget. Repeated wheel packets must already have
  // their next viewport mounted, including after reversing direction.
  const centeredSize = mounted.size
  let probes = 0
  renderer.getSelectedText = () => { probes++; return selection }
  await move(1101,5)
  expect(probes).toBe(0)
  await move(1107,6)
  expect(mounted.has(1126)).toBe(true)
  expect(mounted.size).toBeLessThanOrEqual(centeredSize)
  await move(1113,7)
  expect(mounted.has(1132)).toBe(true)
  expect(mounted.has(1108)).toBe(true)
  await move(1109,8)
  const reversed = new Set(mounted)
  await move(1113,9)
  expect(mounted).toEqual(reversed)
  await move(1102,10)
  expect(mounted.has(1087)).toBe(true)
  expect(mounted.size).toBeLessThanOrEqual(centeredSize)
 }finally{root.unmount()}
 expect(observers.size).toBe(0);expect(mounted.size).toBe(0);expect(hosts.size).toBe(0)
})


test('prepending keys preserves mounted bodies before native metadata reaches its next paint',async()=>{
 let anchor=[501,0],listId=0,token=0,prepend:()=>void=()=>{}
 const targets=new Map<number,unknown>(),observers=new Map<number,(error:null,event:unknown)=>void>()
 const mounted=new Set<string>(),mounts=new Map<string,number>()
 const renderer={applyBatch(json:string){for(const [op,id,value] of JSON.parse(json))if(op==='createElement'&&value==='virtual-list')listId=id;return []},setWindowKeyEvents(){},setWindowSelectionChange(){},getSelectedText(){return null},getListScrollTop(){return anchor},addLayoutObserver(target:unknown,callback:(error:null,event:unknown)=>void){observers.set(++token,callback);targets.set(token,target);return token},removeLayoutObserver(id:number){observers.delete(id);targets.delete(id)},isLayoutObserverActive(id:number){return observers.has(id)}}
 function Body({rowKey}:{rowKey:string}){useEffect(()=>{mounted.add(rowKey);mounts.set(rowKey,(mounts.get(rowKey)??0)+1);return()=>{mounted.delete(rowKey)}},[rowKey]);return <text>{rowKey}</text>}
 function List(){
  const[keys,setKeys]=useState(()=>Array.from({length:3000},(_,i)=>`row-${i}`)),list=useRef<PublicInstance|null>(null)
  prepend=()=>setKeys(old=>[...Array.from({length:1000},(_,i)=>`older-${i}`),...old])
  const window=useTranscriptWindow(keys,list,800,'same-thread')
  return <virtual-list ref={list}>{keys.slice(window.range.start,window.range.end).map(rowKey=><TranscriptSlot key={rowKey} rowKey={rowKey} mounted={true} height={window.height(rowKey)} measure={window.measure} sync={window.sync}><Body rowKey={rowKey}/></TranscriptSlot>)}</virtual-list>
 }
 const root=createRoot(renderer),settle=async()=>{await Bun.sleep(1);flushSync(()=>{});await Bun.sleep(1)}
 try{
  flushSync(()=>root.render(<List/>));await settle()
  expect(mounted.has('row-500')).toBe(true);expect(mounts.get('row-500')).toBe(1)
  // React has new semantic keys, while List still reports the prior paint's
  // numeric offset. Reading it against the new key array would evict row-500.
  flushSync(prepend);await settle()
  expect(mounted.has('row-500')).toBe(true);expect(mounts.get('row-500')).toBe(1)
  anchor=[1501,0]
  const listObserver=[...observers].find(([id])=>targets.get(id)===listId)?.[1]
  expect(listObserver).toBeDefined()
  flushSync(()=>listObserver!(null,{elementId:listId,rect:null,scrollTop:anchor,frame:2}));await settle()
  expect(mounted.has('row-500')).toBe(true);expect(mounts.get('row-500')).toBe(1)
 }finally{root.unmount()}
 expect(mounted.size).toBe(0);expect(observers.size).toBe(0)
})
