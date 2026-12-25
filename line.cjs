'use strict'
// Connected trial only. The stand-alone device profiles are unchanged.
const jobs = [
  {id:'14283', tag:'01020305', kits:12, target:24, hold:true},
  {id:'14284', tag:'01020306', kits:8, target:16, box:'014', tare:640},
  {id:'14285', tag:'01020307', kits:6, target:12, box:'015', tare:590}
]
const route = ['Cutting','Assembly','Packing']
function factory(){
  let active, tote, offset, recent
  const counts = [0,14,10], steps = [0,0,0], events = []
  function read(){
    const job=jobs[active], box=jobs[tote], n=counts[tote], step=steps[active]
    const net=n*80+offset, nearest=Math.round(net/80)
    const qty=Math.abs(net-nearest*80)<=5?nearest:null
    const match=active===tote
    const status=job.hold?'HOLD':!match?'WRONG TOTE':qty===null?'CHECK WEIGHT':
      step<3?'IN PROGRESS':qty<job.target?'SHORT':qty>job.target?'OVER':'REVIEW'
    const instruction={
      HOLD:'Inspection hold. Select another clipboard to continue.',
      'WRONG TOTE':'Place tote '+job.box+' on the scale for this job.',
      'CHECK WEIGHT':'Clear the unexpected load and check the contents.',
      'IN PROGRESS':'Record arrival at '+route[step]+'.',
      SHORT:'Add '+(job.target-n)+' more to reach the sheet quantity.',
      OVER:'Remove '+(n-job.target)+' extra before inspection.',
      REVIEW:'Route and mass agree. Check the parts by hand before release.'
    }[status]
    return {active,tote,step,n,net,qty,offset,job,box,match,status,instruction,recent}
  }
  function act(action,value,utc=new Date().toISOString()){
    if(action==='select' && jobs[value]){
      active=value
    }else if(action==='tote' && jobs[value]?.box){
      tote=value;offset=0
    }else if(action==='load' && [0,24].includes(value)){
      offset=value
    }else if(action==='part' && [-1,1].includes(value)){
      counts[tote]=Math.max(0,Math.min(24,counts[tote]+value))
    }else if(action==='press' && route.includes(value)){
      // Evaluated below so a refused press leaves progress unchanged.
    }else throw Error('Invalid trial action')
    const {job,step,box,qty,net}=read()
    const row={seq:events.length+1,utc,job:'JOB-'+job.id}
    if(action==='select'){
      Object.assign(row,{type:'dock.selected',packet:'D1 '+(active+1)+' '+job.tag,hold:!!job.hold})
      recent='Selected '+job.id+(job.hold?' · held':'')
    }else if(action==='press'){
      const why=job.hold?'Job on hold':step===3?'Route already recorded':value!==route[step]?'Record '+route[step]+' first':''
      if(!why)steps[active]++
      Object.assign(row,{type:why?'station.rejected':'station.arrival',station:value})
      if(why)row.reason=why
      recent=value+(why?' declined · '+why:' recorded')
    }else{
      Object.assign(row,{type:'scale.reading',box:box.box,box_job:'JOB-'+box.id,gross_g:net+box.tare,tare_g:box.tare,net_g:net,parts:qty})
      recent='Tote '+box.box+' · '+net+' g · '+(qty===null?'check weight':qty+' parts')
    }
    const state=read()
    events.push({...row,stage:state.step,status:state.status,summary:recent})
    return state
  }
  function reset(){
    counts.splice(0,3,0,14,10);steps.fill(0);events.length=0;tote=1;offset=0
    act('select',1);act('tote',1)
  }
  reset()
  return {act,read,reset,events}
}
module.exports={factory,jobs,route}
