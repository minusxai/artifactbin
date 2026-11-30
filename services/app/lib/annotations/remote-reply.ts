import {sessionMentions} from './session-mentions';

export function hasReplyText(body:string):boolean{let text=body;for(const match of sessionMentions(body))text=text.replace(match[0],'');return !!text.trim();}
