const {readFileSync}=require('node:fs');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {gzipSync,gunzipSync}=require('node:zlib');
const {randomUUID}=require('node:crypto');
const path=process.argv[2];
const props=new Map([['RC_PROXY_SECRET','mock-test-secret-012345678901234567890'],['ADMIN_PASSWORD','fake-test-admin']]);
const sheets=new Map(), files=[];
let locked=false;
class Sheet {
  constructor(){this.rows=[]}
  getLastRow(){return this.rows.length}
  getLastColumn(){return Math.max(0,...this.rows.map(r=>r.length))}
  getRange(row,col,height=1,width=1){
    const self=this;
    function write(values){for(let i=0;i<height;i++){self.rows[row+i-1]??=[];for(let j=0;j<width;j++) self.rows[row+i-1][col+j-1]=values[i][j]}}
    function read(){return Array.from({length:height},(_,i)=>Array.from({length:width},(_,j)=>self.rows[row+i-1]?.[col+j-1]??''))}
    return {getValues:read,getValue:()=>read()[0][0],setValue:v=>write([[v]]),setValues:write};
  }
  appendRow(row){this.rows.push([...row])}
  deleteRow(row){this.rows.splice(row-1,1)}
  setFrozenRows(){}
  clearContents(){this.rows=[]}
}
const ss={getSheetByName:n=>sheets.get(n)||null,insertSheet:n=>{const s=new Sheet();sheets.set(n,s);return s}};
const blob=(value,type,name)=>{const bytes=Buffer.isBuffer(value)?value:Buffer.from(value);return {name,getBytes:()=>bytes,getDataAsString:()=>bytes.toString('utf8')}};
const folder={setSharing(){},createFile(b){files.push(b.name);return {getId:()=> 'mock-file-'+files.length,setSharing(){}}}};
const context=vm.createContext({
  PropertiesService:{getScriptProperties:()=>({getProperty:k=>props.get(k)||null,setProperty:(k,v)=>props.set(k,String(v)),deleteProperty:k=>props.delete(k)})},
  ContentService:{MimeType:{JSON:'json'},createTextOutput:v=>({setMimeType:()=>({getContent:()=>v})})},
  LockService:{getScriptLock:()=>({waitLock(){assert.equal(locked,false,'nested lock');locked=true},releaseLock(){locked=false}})},
  Utilities:{getUuid:randomUUID,newBlob:blob,base64Encode:b=>Buffer.from(b).toString('base64'),base64Decode:s=>Buffer.from(s,'base64'),gzip:b=>blob(gzipSync(b.getBytes())),ungzip:b=>blob(gunzipSync(b.getBytes())),formatDate:d=>String(new Date(d.getTime()+9*3600000).getUTCMonth()+1)},
  SpreadsheetApp:{getActiveSpreadsheet:()=>ss},
  DriveApp:{getFoldersByName:()=>({hasNext:()=>true,next:()=>folder}),Access:{ANYONE_WITH_LINK:'link'},Permission:{VIEW:'view'}},
  Logger:{log(){}}
});
vm.runInContext(readFileSync(path,'utf8'),context,{filename:'Code.gs'});
const secret=props.get('RC_PROXY_SECRET');
function raw(data){return JSON.parse(context.doPost({postData:{contents:JSON.stringify(data)}}).getContent())}
function call(action,data={}){const r=raw({action,...data,rcProxySecret:secret});assert.equal(locked,false);return r}
function ok(action,data={}){const r=call(action,data);assert.equal(r.success,true,action+': '+JSON.stringify(r));return r}
function get(query={}){return ok('rcProxyGet',{query})}
assert.equal(JSON.parse(context.doGet({}).getContent()).success,false);
assert.equal(raw({action:'rcProxyGet'}).success,false);
assert.equal(sheets.size,0);
const login=ok('verifyAdminPassword',{password:'fake-test-admin'});
const adminToken=login.token;
assert.equal(ok('verifyAdminSession',{adminToken}).authenticated,true);
const config=(hidden=false,identity=false)=>[9,10,11,12].map(month=>({month,adminOverride:month===12&&hidden?'force_hidden':'force_open',showStudentIdentity:identity}));
assert.equal(call('rcSaveSettings',{challenges:config(),adminToken:'wrong'}).success,false);
ok('rcSaveSettings',{challenges:config(),adminToken});
assert.deepEqual(ok('rcGetSettings').rcSettings,config());
const p={id:'test-post',month:12,grade:2,classNum:3,studentNum:14,studentName:'FAKE_STUDENT_NAME',bookTitle:'Test book',bookAuthor:'Test author',content:'Test content',password:'4567',imageUrl:'data:image/jpeg;base64,YWJj',referenceImageUrl:'data:image/png;base64,YWJj',createdAt:'2026-12-28T00:00:00Z'};
ok('submitPost',{post:p});ok('submitPost',{post:p});
assert.equal(files.length,2);
assert.ok(files.every(n=>!n.includes(p.studentName)));
let rows=get({month:'12'}).posts;
assert.equal(rows.length,1);assert.equal(rows[0].studentName,p.studentName);
assert.match(rows[0].imageUrl,/drive.google.com/);assert.match(rows[0].referenceImageUrl,/drive.google.com/);
assert.equal(rows[0].password,undefined);
assert.equal(get({month:'11'}).posts.length,0);
assert.equal(get({after:'2026-12-29T00:00:00Z'}).posts.length,0);
assert.equal(ok('rcPostContext',{id:p.id}).postContext.studentName,p.studentName);
assert.equal(ok('verifyPostPassword',{id:p.id,password:p.password}).matched,true);
const updated=ok('updatePost',{id:p.id,password:p.password,updateData:{studentName:'CHANGED',studentNum:1,content:'New thought'}}).post;
assert.equal(updated.studentName,p.studentName);assert.equal(updated.studentNum,p.studentNum);assert.equal(updated.content,'New thought');
assert.equal(updated.referenceImageUrl,rows[0].referenceImageUrl);
assert.equal(get({action:'getPostEditHistory',id:p.id,adminToken}).history.length,1);
assert.equal(ok('likePost',{id:p.id,viewerId:'viewer-1'}).likes,1);
assert.equal(get({month:'12',viewerId:'viewer-1'}).posts[0].liked,true);
const comment=ok('addComment',{id:p.id,author:'FAKE_COMMENT',text:'Hello',password:'5678'}).comment;
assert.equal(comment.password,undefined);
ok('updateComment',{id:p.id,commentId:comment.id,text:'Updated',password:'5678'});
assert.equal(get({action:'getCommentEditHistory',postId:p.id,commentId:comment.id,adminToken}).history.length,1);
ok('saveRoster',{adminToken,students:[{id:'test',grade:2,classNum:3,studentNum:14,name:p.studentName}]});
assert.equal(get({action:'getRoster'}).roster.length,1);
ok('rcSaveSettings',{adminToken,challenges:config(true)});
assert.equal(call('submitPost',{post:{...p,id:'blocked'}}).success,false);
assert.equal(call('likePost',{id:p.id,viewerId:'new-viewer'}).success,false);
assert.equal(call('updatePost',{id:p.id,password:p.password,updateData:{content:'blocked'}}).success,false);
assert.equal(call('rcProxyGet',{query:{action:'getPostImage',row:'2'}}).success,false);
assert.ok(get({action:'getPostImage',row:'2',adminToken}).imageUrl);
ok('rcSaveSettings',{adminToken,challenges:config(false,true)});
assert.equal(ok('updatePost',{id:p.id,password:p.password,updateData:{studentName:'FAKE_CHANGED'}}).post.studentName,'FAKE_CHANGED');
ok('deleteCommentStudent',{id:p.id,commentId:comment.id,password:'5678'});
ok('deletePostStudent',{id:p.id,password:p.password});
assert.equal(get({month:'12'}).posts.length,0);
assert.equal(sheets.get('게시글_삭제기록').getLastRow(),2);
ok('logoutAdmin',{adminToken});
assert.equal(call('rcSaveSettings',{adminToken,challenges:config()}).success,false);
assert.equal(locked,false);
console.log('PASS: real supplied GAS + integrated module using mock Google services; sessions/settings, two Drive photos, idempotent insert, delta queries, PIN edit, protected identity, like, comments/history, roster, force-hide checks, admin image read, deletion and logout.');
