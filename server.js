const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const { Chess } = require("chess.js");
const { Pool } = require("pg");

const app = express();
app.use(express.static("public"));
app.get("/api/health", (_req,res) => res.json({ok:true, database:!!process.env.DATABASE_URL}));
const pool = process.env.DATABASE_URL ? new Pool({connectionString:process.env.DATABASE_URL, ssl:{rejectUnauthorized:false}}) : null;
if (pool) pool.query("CREATE TABLE IF NOT EXISTS games (id BIGSERIAL PRIMARY KEY, white TEXT, black TEXT, result TEXT, pgn TEXT, played_at TIMESTAMPTZ DEFAULT NOW())").catch(console.error);
app.get("/api/history", async (_req,res) => {
  if (!pool) return res.json({games:[], persistent:false});
  try { const q=await pool.query("SELECT id,white,black,result,played_at FROM games ORDER BY id DESC LIMIT 30"); res.json({games:q.rows,persistent:true}); }
  catch(e){res.status(500).json({error:"History unavailable"});}
});
const server = http.createServer(app);
const wss = new WebSocket.Server({server});
const waiting=[];
const rooms=new Map();
function send(ws,data){if(ws.readyState===WebSocket.OPEN) ws.send(JSON.stringify(data));}
function broadcast(room,data){for(const p of room.players) send(p.ws,data);}
function finish(room,result){
  if(room.done)return; room.done=true;
  const payload={type:"over",result,pgn:room.chess.pgn()};
  broadcast(room,payload);
  if(pool) pool.query("INSERT INTO games(white,black,result,pgn) VALUES($1,$2,$3,$4)",[room.players[0].name,room.players[1].name,result,room.chess.pgn()]).catch(console.error);
  rooms.delete(room.id);
}
wss.on("connection", ws=>{
  ws.name="Guest"; ws.room=null;
  ws.on("message", raw=>{
    let msg; try{msg=JSON.parse(raw)}catch{return}
    if(msg.type==="join"){
      ws.name=String(msg.name||"Guest").slice(0,20);
      const opponent=waiting.shift();
      if(opponent && opponent.readyState===WebSocket.OPEN){
        const room={id:Math.random().toString(36).slice(2),chess:new Chess(),players:[{ws:opponent,name:opponent.name,color:"w"},{ws,name:ws.name,color:"b"}],done:false};
        rooms.set(room.id,room); opponent.room=ws.room=room;
        send(opponent,{type:"matched",color:"w",opponent:ws.name,fen:room.chess.fen()});
        send(ws,{type:"matched",color:"b",opponent:opponent.name,fen:room.chess.fen()});
      }else waiting.push(ws);
    }else if(msg.type==="move" && ws.room){
      const room=ws.room; if(room.done)return;
      const player=room.players.find(p=>p.ws===ws);
      if(!player || room.chess.turn()!==player.color)return;
      try{
        const move=room.chess.move({from:msg.from,to:msg.to,promotion:msg.promotion||"q"});
        if(!move)return;
        broadcast(room,{type:"move",fen:room.chess.fen(),san:move.san,by:player.name});
        if(room.chess.isGameOver()){
          const result=room.chess.isCheckmate()?(room.chess.turn()==="w"?"0-1":"1-0"): "½-½";
          finish(room,result);
        }
      }catch{}
    }else if(msg.type==="resign" && ws.room){
      const room=ws.room, p=room.players.find(x=>x.ws===ws);
      if(p)finish(room,p.color==="w"?"0-1":"1-0");
    }
  });
  ws.on("close",()=>{
    const i=waiting.indexOf(ws); if(i>=0)waiting.splice(i,1);
    if(ws.room && !ws.room.done){const p=ws.room.players.find(x=>x.ws===ws); if(p)finish(ws.room,p.color==="w"?"0-1":"1-0");}
  });
});
const port=process.env.PORT||3000;
server.listen(port,()=>console.log("Chesslify running on port "+port));
