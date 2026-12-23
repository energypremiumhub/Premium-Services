
function render(){

 const channels=connections.filter(x=>x.type==="channel");
 const groups=connections.filter(x=>x.type==="group");

 document.getElementById("channelList").innerHTML=

  channels.length

  ?`<div class="list">${channels.map(x=>`
    <button class="item" style="width:100%;text-align:left"
     onclick="openChannelDetail('${safe(x.id)}')">
     <div>
      <strong>${safe(x.title||"Telegram Channel")}</strong>
      <small>${safe(x.username?"@"+String(x.username).replace(/^@/,""):"")} · အဖွဲ့ဝင် ${Number(x.members_count??x.members??0).toLocaleString()} ဦး</small>
     </div>
     <span class="tag">အသေးစိတ် →</span>
    </button>`).join("")}</div>`

  :empty("radio-tower","Channel မရှိသေးပါ","Channel ချိတ်ဆက်ပြီးပါက ဒီနေရာမှာ ပေါ်လာပါမယ်။");

 document.getElementById("groupList").innerHTML=

  groups.length

  ?`<div class="list">${groups.map(itemHTML).join("")}</div>`

  :empty("users-round","Group မရှိသေးပါ","Group ချိတ်ဆက်ပြီးပါက ဒီနေရာမှာ ပေါ်လာပါမယ်။");

 document.getElementById("recentConnections").innerHTML=

  connections.length

  ?`<div class="list">${connections.slice(0,5).map(itemHTML).join("")}</div>`

  :empty("orbit","ချိတ်ဆက်ထားသော အကောင့်မရှိသေးပါ","စတင်ရန် Telegram ချိတ်ဆက်ပါ။");

 document.getElementById("dashboardBalance").textContent=
  walletBalance.toLocaleString()+" Points";

 document.getElementById("walletBalance").textContent=
  walletBalance.toLocaleString()+" Points";

 document.getElementById("totalEarned").textContent=
  walletBalance.toLocaleString()+" Points";

 const userTotal=currentUser?1:0;

 const stats={
  userCount:userTotal,
  adCount:0,
  channelCount:channels.length,
  groupCount:groups.length
 };

 Object.entries(stats).forEach(([id,value])=>{
  const element=document.getElementById(id);
  if(element)element.textContent=value.toLocaleString();
 });

 icons();

}
