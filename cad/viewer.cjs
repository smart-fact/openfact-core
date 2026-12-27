// Run after model.py. Bundles a self-contained page with the actual fit samples.
const fs=require('node:fs'), build=require('esbuild').buildSync
const read=file=>fs.readFileSync(file,'utf8')
const models=['face','pico-back','wukong-back'].map(key=>fs.readFileSync(key+'.stl').toString('base64'))
const js=build({nodePaths:require.resolve.paths('three'),entryPoints:['view.js'],bundle:true,write:false,minify:true,format:'iife',define:{MESHES:JSON.stringify(models)}}).outputFiles[0].text
const license=read(require('path').resolve(require.resolve('three'),'../../LICENSE'))
fs.writeFileSync(process.argv[2],read('viewer.html').replace('<!--APP-->',()=>'<script>'+js+'</script>\n<!--'+license+'-->'))
