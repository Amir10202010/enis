// A synthetic school; no real credentials or network calls are used.
// sessionLock models ASP.NET session state: concurrent requests of one student wait, polling every sessionLock ms.
export function createSchool({host='https://sms.performance.nis.edu.kz',yearCount=24,enrolledYears=3,subjectCount=15,delay=2,sessionLock=0,scores=null,missingPeriods=[]}={}){
  const locked=new Set();
  const calls=[],diaries=new Map(),activeByStudent=new Map(),peaks=new Map();
  let active=0,peak=0,contextErrors=0;
  const catalog=Array.from({length:yearCount},(_,i)=>({Id:'y'+i,Name:(2026-i)+'-'+(2027-i)+' учебный год',Data:{IsActual:i===0}}));
  async function json(student,path,params={}){
    if(sessionLock){while(locked.has(student))await new Promise(resolve=>setTimeout(resolve,sessionLock));locked.add(student)}
    calls.push({student,path,...params});active++;peak=Math.max(peak,active);
    const count=(activeByStudent.get(student)||0)+1;activeByStudent.set(student,count);peaks.set(student,Math.max(peaks.get(student)||0,count));
    try{
      if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
      if(path==='/Ref/GetSchoolYears')return structuredClone(catalog);
      if(path==='/Ref/GetPeriods')return [4,3,2,1].map(n=>({Id:params.schoolYearId+':'+n,Name:n+'-я четверть'}));
      if(path==='/JceDiary/GetParallels'){
        if(missingPeriods.includes(params.periodId))throw new Error('Период не найден.');
        if(Number(/^y(\d+):/.exec(params.periodId)?.[1])>=enrolledYears)throw Object.assign(new Error('Не удалось получить список параллелей'),{status:502,code:'UPSTREAM'});
        return[{Id:'parallel'}];
      }
      if(path==='/JceDiary/GetKlasses')return[{Id:'klass',Name:'11H',OrganizationName:'НИШ Астана-Нура'}];
      if(path==='/JceDiary/GetStudents')return[{Id:student,Name:'Синтетический ученик '+student}];
      if(path==='/JceDiary/GetJceDiary'){diaries.set(student,params.periodId);return{Url:'/Jce/Diary/Index'}}
      if(path==='/Jce/Diary/GetSubjects')return Array.from({length:subjectCount},(_,i)=>({Id:'s'+i,Name:'Предмет '+i,Score:scores?scores(student,i,diaries.get(student)):45,Mark:0,JournalId:student+'|'+diaries.get(student)+'|j'+i,Evaluations:[{Id:'sor',Type:2,ShortName:'СОР',Percent:50,Formula:0},{Id:'soch',Type:3,ShortName:'СОЧ',Percent:50,Formula:0},{Id:'unused',Type:0,ShortName:'Другая',Percent:0,Formula:0}]}));
      if(path==='/Jce/Diary/GetResultByEvalution'||path==='/Jce/Diary/GetScaleItems'){
        if(params.journalId.split('|')[1]!==diaries.get(student)){contextErrors++;throw new Error('Diary context changed during a read')}
        if(path.endsWith('GetScaleItems'))return[{Start:0,End:39,Result:2},{Start:40,End:64,Result:3},{Start:65,End:84,Result:4},{Start:85,End:100,Result:5}];
        return[{Id:params.evalId,Name:params.evalId,Score:params.evalId==='sor'?18:-1,MaxScore:params.evalId==='soch'?40:20}];
      }
      throw new Error('Unexpected synthetic route '+path);
    }finally{active--;activeByStudent.set(student,activeByStudent.get(student)-1);if(sessionLock)locked.delete(student)}
  }
  return{
    host,calls,catalog,
    get peak(){return peak},get peaks(){return peaks},get contextErrors(){return contextErrors},get active(){return active},
    client(student='a'){return{host,json:(path,params)=>json(student,path,params),request:async()=>new Response('<html></html>')}},
    async fetch(url,init){
      const path=new URL(url).pathname,student=/(?:^|;\s*)student=([^;]+)/.exec(init.headers.Cookie)?.[1];
      if(!student)throw new Error('Synthetic student cookie required');
      if(path==='/Jce/Diary/Index'){if(delay)await new Promise(resolve=>setTimeout(resolve,delay));return new Response('<html></html>')}
      try{return Response.json({success:true,data:await json(student,path,Object.fromEntries(new URLSearchParams(init.body)))})}
      catch(error){return Response.json({success:false,message:error.message})}
    }
  };
}
