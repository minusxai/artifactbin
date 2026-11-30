import {it,expect} from 'vitest';
import {htmlAssetLinks,rewriteHtmlAssetUrls} from '..';
it("discovers actual byte attributes while excluding link declarations, scripts and templates",()=>{
 const source='<html><head><link rel="af-resolver" href="ref:Back01"><script>const x="ref:Hidden";</script><template><img src="ref:Hidden"></template></head><body><img data-af-id="n1" src="ref:Image1"><a href="ref:File01">File</a><img src="https://example.com/photo.png"></body></html>';
 expect(htmlAssetLinks(source)).toEqual({refs:['Image1'],linkRefs:['File01'],imageUrls:['https://example.com/photo.png'],misaddressed:[]});
 // The address and the deprecated alias are one reference; a page address where bytes load says what to write.
 expect(htmlAssetLinks('<img src="/a/Image1/raw?w=320"><img src="ref:Image1"><a href="/a/File01/raw">f</a><a href="/a/Page01">p</a><img src="/a/Page01">')).toEqual({refs:['Image1'],linkRefs:['File01'],imageUrls:[],misaddressed:['/a/Page01 is the artifact\'s page, not its bytes: write /a/Page01/raw']});
 const rendered=rewriteHtmlAssetUrls(source,new Map([['ref:Image1','/a/Image1/raw?v=2'],['https://example.com/photo.png','/assets/hash']]));
 expect(rendered).toContain('<img data-af-id="n1" src="/a/Image1/raw?v=2">');expect(rendered).toContain('src="/assets/hash"');expect(rendered).toContain('<a href="ref:File01">');expect(source).toContain('src="ref:Image1"');
});
