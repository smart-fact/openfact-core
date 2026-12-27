import * as T from 'three'
import {STLLoader} from 'three/addons/loaders/STLLoader.js'
import {OrbitControls} from 'three/addons/controls/OrbitControls.js'
const el=id=>document.getElementById(id),stage=el('stage')
function start(){
 const renderer=new T.WebGLRenderer({alpha:true,antialias:true})
 renderer.setPixelRatio(Math.min(devicePixelRatio,2))
 stage.appendChild(renderer.domElement)
 const camera=new T.OrthographicCamera(-100,100,70,-70,.1,1800)
 const scene=new T.Scene(),controls=new OrbitControls(camera,renderer.domElement)
 controls.enablePan=false;controls.enableZoom=false
 const render=()=>renderer.render(scene,camera)
 controls.addEventListener('change',render)
 scene.add(new T.HemisphereLight(0xffffff,0xcfe6ef,1.85))
 for(const [x,y,z,intensity] of [[80,170,140,2.2],[-65,30,-135,1.55]]){
 const light=new T.DirectionalLight(0xffffff,intensity);light.position.set(x,y,z);scene.add(light)}
 const [bezel,display,spacers,back,electronics]=Array.from({length:5},()=>{let g=new T.Group();scene.add(g);return g})
 function mesh(group,geo,colour,x=0,y=0,z=0){
 let m=new T.Mesh(geo,typeof colour==='object'?colour:new T.MeshStandardMaterial({color:colour,roughness:.64}))
 m.position.set(x,y,z);group.add(m);return m}
 function box(g,w,h,d,c,x,y,z){return mesh(g,new T.BoxGeometry(w,h,d),c,x,y,z)}
 function circle(g,r,d,c,x,y,z){let m=mesh(g,new T.CylinderGeometry(r,r,d,32),c,x,y,z);m.rotation.x=Math.PI/2;return m}
 const loader=new STLLoader()
 const parts=MESHES.map((data,i)=>{
 const geo=loader.parse(Uint8Array.from(atob(data),c=>c.charCodeAt(0)).buffer)
 geo.rotateX(Math.PI)
 return mesh(i?back:bezel,geo,i?0x36444a:0x283338)
 })
 const amber=0xef6626, dark=0x182224,metal=0xbbbdba
 for(let x of [-60,60])for(let y of [-20,20]){
 circle(spacers,3.1,24,amber,x,y,-17)
 circle(bezel,2.65,.6,metal,x,y,.3);circle(bezel,1.3,.7,dark,x,y,.35)}
 box(display,89.5,38,1.6,0x165279,12.5,0,-6)
 box(display,78,36.7,3,dark,12.5,0,-3.6)
 const sheet=document.createElement('canvas')
 sheet.width=888;sheet.height=384
 const c=sheet.getContext('2d')
 c.scale(3,3);c.fillStyle='#e3e5da';c.fillRect(0,0,296,128);c.fillStyle='#121d1a'
 c.font='bold 16px Arial';c.fillText('JOB 14284     /     8 KITS     /     REV B',9,21)
 c.fillRect(0,28,296,2);c.font='bold 32px Arial';c.fillText('Ready to cut',8,64)
 c.font='bold 18px Arial';c.fillText('16 pivot brackets',9,89);c.fillRect(0,99,296,1)
 c.font='bold 15px Arial';c.fillText('ORDER CHECK     /     CUTTING',9,119)
 const texture=new T.CanvasTexture(sheet);texture.colorSpace=T.SRGBColorSpace
 mesh(display,new T.PlaneGeometry(66.89,29.05),new T.MeshBasicMaterial({map:texture}),12.5,0,-2.05)
 box(display,24,24,15.7,dark,-46,0,-10.1)
 for(let i=0;i<64;i++){
 const on=[0,1,3,134,204,120,48,0][i>>3]&(128>>(i%8))
 box(display,2.12,2.12,.25,on?new T.MeshBasicMaterial({color:0x39ff94}):0x2d393c,-46+((i%8)-3.5)*2.65,(3.5-(i>>3))*2.65,-2.12)}
 const pico=new T.Group(),kong=new T.Group()
 electronics.add(pico,kong)
 box(pico,51,21,1.6,0x15705b,0,0,0)
 for(let i=0;i<20;i++)for(let y of [-8.89,8.89]){
 circle(pico,.8,1.8,0xeac77f,i*2.54-24.13,y,0)
 circle(pico,.45,1.85,dark,i*2.54-24.13,y,0)}
 box(pico,8,8,1.2,dark,-6,0,-1.4)
 box(pico,11,11,2,metal,11,0,-1.8)
 box(pico,6,8,3,metal,-24,0,-2.3)
 box(pico,4,3,1.7,0xf1eee3,-15,3,-1.6)
 box(kong,87.8,55.8,9,0x172d36,0,0,-4.5)
 box(kong,85,53,2,0x205177,0,0,-10)
 for(let x of [-35,35])for(let i=0;i<12;i++)
 box(kong,8,1.8,5,i%2?0xe2af43:0x222728,x,i*3.4-19,-13.5)
 let tall=false
 function layout(){
 const spread=+el('explode').value/100
 const w=stage.clientWidth,h=stage.clientHeight
 renderer.setSize(w,h)
 const width=Math.max(158+spread*96,(tall?114:95)*w/h)
 camera.left=-width/2;camera.right=width/2;camera.top=width*h/w/2;camera.bottom=-camera.top;camera.updateProjectionMatrix()
 parts[1].visible=!tall;parts[2].visible=kong.visible=tall
 pico.position.z=tall?-18:-6
 bezel.position.z=19+76*spread
 display.position.z=19+34*spread
 spacers.position.z=19
 back.position.z=-10-25*spread
 electronics.position.z=-14-61*spread
 el('size').textContent=tall?'128 × 70 mm rear cradle · Optional WuKong carrier · GP0 / GP1':'128 × 50 mm backplate · Direct Pico mount · GP8 / GP9'
 el('compact').setAttribute('aria-pressed',String(!tall));el('tall').setAttribute('aria-pressed',String(tall));render()
 }
 function angle(x,y,z){camera.position.set(x,y,z);controls.update();layout()}
 el('compact').onclick=()=>{tall=false;angle(130,100,315)}
 el('tall').onclick=()=>{tall=true;angle(-170,95,-295)}
 el('front').onclick=()=>angle(0,0,300)
 el('rear').onclick=()=>angle(0,0,-300)
 el('reset').onclick=()=>{el('explode').value=0;angle(130,100,315)}
 el('explode').oninput=()=>angle(270,85,155)
 new ResizeObserver(layout).observe(stage)
 el('reset').onclick()
}
try{start()}catch(e){stage.textContent='3D preview unavailable. Download the STEP files to inspect both assemblies.';console.error(e)}
