import {it,expect} from 'vitest';
import {hasReplyText} from '@/lib/annotations';
const mention=(name:string,id:string)=>`[@${name}](/chat?session=${id.repeat(64)})`;
it('a reply with only session mentions has no text',()=>{
 const a=mention('claude','a');
 expect(hasReplyText(a+' ')).toBe(false);expect(hasReplyText(a+' please fix')).toBe(true);
});
