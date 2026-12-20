'use strict';
module.exports=function scopedFixture({outcome='NO_SHOW',contact={firstname:'John',lastname:'Smith',email:'john@example.test'},onRequest=()=>{}}={}) {
  return async (url,options={})=>{
    onRequest(url,options);
    const path=new URL(url).pathname;
    let data;
    if(path.endsWith('/meetings/search'))data={total:1,results:[{id:'42',properties:{hubspot_owner_id:'5',hs_meeting_outcome:outcome}}]};
    else if(path.endsWith('/meetings/42/associations/contacts'))data={results:[{toObjectId:'7'}]};
    else if(path.endsWith('/contacts/batch/read'))data={status:'COMPLETE',results:[{id:'7',properties:contact}]};
    else throw Error('unexpected request');
    return {ok:true,json:async()=>data};
  };
};
