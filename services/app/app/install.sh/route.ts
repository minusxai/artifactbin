import {installScript,skillServer} from '@/lib/skills';
/** The skill installer for this server's own archive (the same origin the archive itself is built for). */
export async function GET(request:Request){
 return new Response(installScript(skillServer(request)),{headers:{'Cache-Control':'public, max-age=300','Content-Type':'text/plain; charset=utf-8'}});
}
