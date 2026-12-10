// Distinct logo marks for every agent Poly knows (`src/providers.ts`: Claude, Codex, and offered ACP agents); any agent
// without a bundled logo (e.g. Junie, siGit, or user-added agents) falls back to an initial on a letter tile. Follows
// Orca's approach (`AgentIcon.tsx`: inline SVG when available, bundled 32–64 px image otherwise, letter tile last),
// drawn at 14 px. All assets are embedded in this file with no network fetches; monochrome marks inherit `currentColor`
// so they adapt to every theme.
//
// `agentLogo(id, size)`: the logo as an `svg` element. `agentMark(id, name)`: the page's one mark of an agent, the logo in a
// `.agent-mark` span (`styles.css`), titled with the agent's name.
//
// The paths and pictures below are copied whole from two MIT-licensed projects, each named on its entry:
//   Orca (stablyai/orca, at ab304f7c): "MIT License. Copyright (c) 2026 Lovecast Inc."
//   T3 Code (pingdotgg/t3code, at 0938476b): "MIT License. Copyright (c) 2026 T3 Tools Inc."
// for both: "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
// documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
// rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
// persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice
// and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS
// PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
// MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
// HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
// ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE."
// The marks themselves are their makers'.

const NS = 'http://www.w3.org/2000/svg';
const VECTORS = {
  // T3 Code `Icons.tsx` `ClaudeAI`
  "claude": { box: "0 0 256 257", paths: [{"d": "m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z", "fill": "#d97757"}] },
  // Orca `provider-icons.tsx` `OpenAIIcon`
  "codex": { box: "0 0 24 24", paths: [{"d": "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z", "fill": "currentColor", "rule": "evenodd"}] },
  // T3 Code `Icons.tsx` `CursorIcon`
  "cursor": { box: "0 0 466.73 532.09", paths: [{"d": "M457.43,125.94L244.42,2.96c-6.84-3.95-15.28-3.95-22.12,0L9.3,125.94c-5.75,3.32-9.3,9.46-9.3,16.11v247.99c0,6.65,3.55,12.79,9.3,16.11l213.01,122.98c6.84,3.95,15.28,3.95,22.12,0l213.01-122.98c5.75-3.32,9.3-9.46,9.3-16.11v-247.99c0-6.65-3.55-12.79-9.3-16.11h-.01ZM444.05,151.99l-205.63,356.16c-1.39,2.4-5.06,1.42-5.06-1.36v-233.21c0-4.66-2.49-8.97-6.53-11.31L24.87,145.67c-2.4-1.39-1.42-5.06,1.36-5.06h411.26c5.84,0,9.49,6.33,6.57,11.39h-.01Z", "fill": "currentColor"}] },
  // T3 Code `Icons.tsx` `KiroIcon` (its `rect rx="260"` as a path)
  "kiro": { box: "0 0 1200 1200", paths: [{"d": "M0 260A260 260 0 0 1 260 0H940A260 260 0 0 1 1200 260V940A260 260 0 0 1 940 1200H260A260 260 0 0 1 0 940Z", "fill": "#9046FF"}, {"d": "M398.554 818.914C316.315 1001.03 491.477 1046.74 620.672 940.156C658.687 1059.66 801.052 970.473 852.234 877.795C964.787 673.567 919.318 465.357 907.64 422.374C827.637 129.443 427.623 128.946 358.8 423.865C342.651 475.544 342.402 534.18 333.458 595.051C328.986 625.86 325.507 645.488 313.83 677.785C306.873 696.424 297.68 712.819 282.773 740.645C259.915 783.881 269.604 867.113 387.87 823.883L399.051 818.914H398.554Z", "fill": "#fff"}, {"d": "M636.123 549.353C603.328 549.353 598.359 510.097 598.359 486.742C598.359 465.623 602.086 448.977 609.293 438.293C615.504 428.852 624.697 424.131 636.123 424.131C647.555 424.131 657.492 428.852 664.447 438.541C672.398 449.474 676.623 466.12 676.623 486.742C676.623 525.998 661.471 549.353 636.375 549.353H636.123Z", "fill": "#000"}, {"d": "M771.24 549.353C738.445 549.353 733.477 510.097 733.477 486.742C733.477 465.623 737.203 448.977 744.41 438.293C750.621 428.852 759.814 424.131 771.24 424.131C782.672 424.131 792.609 428.852 799.564 438.541C807.516 449.474 811.74 466.12 811.74 486.742C811.74 525.998 796.588 549.353 771.492 549.353H771.24Z", "fill": "#000"}] },
  // Orca `agent-icon-glyphs.tsx` `PiIcon`
  "pi-acp": { box: "0 0 800 800", paths: [{"d": "M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z", "fill": "currentColor", "rule": "evenodd"}, {"d": "M517.36 400 H634.72 V634.72 H517.36 Z", "fill": "currentColor"}] },
  // Orca `agent-icon-glyphs.tsx` `KiloIcon`
  "kilo": { box: "0 0 512 512", paths: [{"d": "M512 0H0V512H512V0Z", "fill": "black"}, {"d": "M322 377H377V421H307.857L278 391.143V322H322V377ZM421 307.857L391.143 278H322V322L377 322V377H421V307.857ZM234 278H190V322H234V278ZM91 391.143L120.857 421H234V377H135V278H91V391.143ZM371.172 189.999V120.856L341.315 90.9995H278V135H327.172V189.999H278V233.999H421V189.999H371.172ZM135 91H91V233.999H135V184.5H190V233.999H234V184.5L190 140.5H135V91ZM234 91H190V140.5H234V91Z", "fill": "#FAF74F"}] },
  // Orca `agent-icon-glyphs.tsx` `CopilotIcon`
  "github-copilot-cli": { box: "0 0 16 16", paths: [{"d": "M7.998 15.035c-4.562 0-7.873-2.914-7.998-3.749V9.338c.085-.628.677-1.686 1.588-2.065.013-.07.024-.143.036-.218.029-.183.06-.384.126-.612-.201-.508-.254-1.084-.254-1.656 0-.87.128-1.769.693-2.484.579-.733 1.494-1.124 2.724-1.261 1.206-.134 2.262.034 2.944.765.05.053.096.108.139.165.044-.057.094-.112.143-.165.682-.731 1.738-.899 2.944-.765 1.23.137 2.145.528 2.724 1.261.566.715.693 1.614.693 2.484 0 .572-.053 1.148-.254 1.656.066.228.098.429.126.612.012.076.024.148.037.218.924.385 1.522 1.471 1.591 2.095v1.872c0 .766-3.351 3.795-8.002 3.795Zm0-1.485c2.28 0 4.584-1.11 5.002-1.433V7.862l-.023-.116c-.49.21-1.075.291-1.727.291-1.146 0-2.059-.327-2.71-.991A3.222 3.222 0 0 1 8 6.303a3.24 3.24 0 0 1-.544.743c-.65.664-1.563.991-2.71.991-.652 0-1.236-.081-1.727-.291l-.023.116v4.255c.419.323 2.722 1.433 5.002 1.433ZM6.762 2.83c-.193-.206-.637-.413-1.682-.297-1.019.113-1.479.404-1.713.7-.247.312-.369.789-.369 1.554 0 .793.129 1.171.308 1.371.162.181.519.379 1.442.379.853 0 1.339-.235 1.638-.54.315-.322.527-.827.617-1.553.117-.935-.037-1.395-.241-1.614Zm4.155-.297c-1.044-.116-1.488.091-1.681.297-.204.219-.359.679-.242 1.614.091.726.303 1.231.618 1.553.299.305.784.54 1.638.54.922 0 1.28-.198 1.442-.379.179-.2.308-.578.308-1.371 0-.765-.123-1.242-.37-1.554-.233-.296-.693-.587-1.713-.7Z", "fill": "currentColor"}, {"d": "M6.25 9.037a.75.75 0 0 1 .75.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 .75-.75Zm4.25.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 1.5 0Z", "fill": "currentColor"}] },
  // Orca `agent-icon-glyphs.tsx` `OpenCodeIcon`
  "opencode": { box: "0 0 512 512", paths: [{"d": "M320 224V352H192V224H320Z", "fill": "currentColor", "opacity": "0.28"}, {"d": "M384 416H128V96H384V416ZM320 160H192V352H320V160Z", "fill": "currentColor", "rule": "evenodd"}] },
};
const PICTURES = {
  // Orca `src/shared/agent-icons/antigravity.png`
  "antigravity": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAABYlBMVEVHcEw5iPw2i/IziPztaDo3ifeJwGA6iPhkhug3ifjtVEg6ivgujO00h/8wivRztHQ0iftrgdLrhy41ifA0iPs+mMJNrp7rWEgwifjgryrcVmJ4wXDiUlmPeMCGxWK3w0FhprPZVmJato0pktxVjflCqKqjbqeLxWKQeL/opSZBp6z1Uj3Xuy01ifwwiPg1h/87if8wh/wvivRCiv4vi+8zktxNjPsvjek1ltEwj+Q5nMTwV0BDpK9Rg+hZifJ5e8tMq6C7ZHk+h/k2h/nOW2lXsJBAn7mGdrx1vG9dgd1Jh/SebZ3lU07meDlitoKuZo1kfszdWlOgvlBWk69wgttBhe/Ia14/iOTaZ01Cj87gpSxzfbOHdqeVcaxMh9O7uz90loxwiKFah77GelWfrVdToKGSe4uud2+kcIXlky6Sm22+qENyp37Mh0iHq2pfpo6tmVeuh2LSszGJhonJlkKWi3VeO12PAAAALXRSTlMARBro/o/8f/1lxVMt8q79vAf6/cv6i23YVBo4QcePmg6TzuC5S3QaM6re4bufpM1dAAADxklEQVRYhZ2X+T9iURTAXz2VVIQYxowxY4wxM7wShWwVSrIvlchStopR+P/n3O0t3tqcH933/d5zzj339sFxBjE40dOz3dbxwegbI/z09AEE221tsf9STJyC4IEIYh2t83+aTVEAht+t8l+aRPC4TVJoNYfBi4tms3b6+voIhjw2fG1JcAFRq9WwoJxv2wdB7GMrBcgE5e18Pr8fy7ZSxPgBRKVSe35+fmyUy2VsiMU+WU8A85UKCBpIcAKCbDZrOYURkkDlqfpcbSDDyUl+HxmspjB84HQ6nyCq1epbo3F3d0INVlNwyniIO2RYW0OGbkv8kNOZTnd1ddXr9cvLt5e3WzDEicHanRjGfB3zl5cvL7e39/fxeBwMFmvA/E79LwQIrmSGtX0rwzSUTqd3dtYBv7k5PLyCOEOGXWywUEP3MObXAUcCMBSvzs62qMFKDV0if4ji+rpYLIJhaxcbzPlxzK+uLi5ubBz2AS8z7MbXzGepX+L7+gqFAjLsIcM5TsL8Un9T8oVSqbS3t7dSTFGDqYDxCwtzc8DnmCGVOscGs4MckvjC3OzsbC6XWyqVNsFAFLs/zFog7Y/w+RwyLG1Khs9mLZDx8/PRaDSHFZugoAZjvlvOR6Mzvb29x8fHS0s4CWRInf80FIwp+RlqOMaGoxWkMG5Cv5Kfnp5KJpMJ0QCKlHETfsl5wKeQIJkARYYYQGHEj0j8DOGxAAyZDBja25HAqAlj8v0RHgqFiAAZlrHhyGXUAjUPIYiG5XZQGDWhT1F/iPKCMCk3tOs/rXbF/qGQz+9wu12dvDAZDCbCCSRACpuuwE3nj/C8h/3dFhCCwWA4HIlEkMGhK+iU56/4zI0F4Qwx6AogAbw/4t3KJRsxkBzsOrxXxqvOSm5wa9EQDjpAwHeqV11YgAyR7zqCUfEAfFrLAZZCJKJ9kHapgZoHZReLiHi01jmX2AC/doYu0aBdwyi7QSG9LvvENmiterUnQB50GsLaNTjEG6A/6zwzaBXJTlA9AlLYBGYYUa15WAJJfZ7jBphBvcsAK0BvzHB4BWRACtUKK4A34jnOzwzv9/GzBPQvOw67QA3vNvIyPmDMw2ERQTCsPMkA8NPoDdObISl8NAdFCh46gkZHyMImCEQh/7aX8gPmPLxbzCBl20l+RKwUwIpACrFfbsZr31JVeAVqoJfGy34E9F/bd+GhBgEPg53xGs+YXriYAU0NT/PXeUW0w8EM3Zyr9f3lOTg4fqq1+lm4icDHEd7kBmiFF58mz9n40IDL2r8yqiQCvN/+D+aPcPZ+RgT3AAAAAElFTkSuQmCC",
  // Orca `src/shared/agent-icons/hermes.png`
  "hermes": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAPFBMVEVzc3Pn5+ccHBszMzMBAQH///8AAAAYGBgLCwscHBxLS0vGxsbX19dfX19+fn7z8/OgoKCysrKGhoaSkpIgp1CAAAAACnRSTlP9////ff//gICA//OAVQAABGdJREFUWIWll4uWnCAMQANUuiXh/f//2gRQAZ1te8rZs6MOXPNOBn7Af60f8Cse/7HUF/xUn76MmIJ3zodM/w6IRDml4uxYgO+CfgBQShnba1U6ESa9IV4BebxXB/lK+QuBfwXI2t6rypOy3n4PIGeX5eTbcN36PwGS3ZcWzS8tLHwLiP5xnDVnQtTnrU7fAJTZT2vtq5eX5v5Ae4v4EaBMe89N8c5mMaoccSKMNiGpED8BjNO6ndKDYUhsZsHwf7SWTVlEm/QBUCoTjE38KvBOGOnIKpJxSkKqpphTjCyQia8AQiJvTMrVGeRHThIgskLGuiL+0Zg0uMTo/ArI/KFqbW+jopTsihGaI8SVirXjS8cAH18AlChGRVB9CRokgkz1tQ5rdDNa/muGohcAeO0L6OGD0+1mXJRDEQe0k7BgQHkBaDf5z27xbD00J8hzPWJrA9Dlu+7AjaCT9m6A9VBpBdRL7H4grAC2CHuAwabvCw8AbAeSXm61JAmf1q4D3ANwZdE4CHUFdN3ZGONefQaMK1pFuFXpn/hZhVFHfbeCeRCGii9GPBd5KLaqI0EpIe+EISDsADo3tNJbsTifh7NXXYYO5hFIvlmqUE+U3EpRV3TIMOLktJHaAapJB1jbKRLRi4V4AQIi+UkH3AFcj0wSo41UKxyvQJMEdrjYd5XqA8AZn9Em0+I8YoYS6MUGLRjtHUprVVY2lO4gzmw1jLg7cujwCkBrpkztK34A0Bsg28f528GbI9MbILFt9hacd8AQwb8BqlUYt2Hi6qx6Beg3ANgY9xa+F6crHegF4Cwbf7Ph5sVWFScjrAAu+Rj6ZHLaYrehVIYugnsC+G2eG5yBSQ1c9Ze6IlkhUsQHgPPBqoQHTmr0PL8tKScF4Ec6LAARN6h1lmqVxuAsQasyeVTWBdC2TePG5YSibgmGQqh7TRiAPgS2+WadYboT6JpQWmltgNCN0AHU63yY/HsCesyco9M16VjM3QgdUHoKzO6Z7Gr9FUy3N5D1TQoHwIdrs+wnTuZcId9hkGEHEErL9QPgzGWCeeUB4CKVt/M2ZjFXyQ3A013oe/UauNRtQE+4kSrsj+SjABScRbfs25pnHW7P+eVChqOaLkEYhbOWtUlbsO8dzqIYJRyg1c9mg96Asmixpi88ClJbukV4OkyXgDVE5BxoVlgaPSxNbwK0/+wJPyLRW5e6q+rcDOvh1TuhUThw8gBcU/aUNrbyZJm5bOCjRfeV2JPxSibsfSvOJohovKYRDM61YdmFU0dNYoUpG8lRXGcldhN3Kw4iFwqbHZCUwlJ6j7TJSWWe09k6EGEnKyJVUSCTwrudkpFMlARxcQV09dMUNO5g/7KYMgVODVAn1038KGkVCh2zybR1dCiltJ2LteKR3obR1B+/2u5O5NhLKJ360GuRYLXc2QMfgLsPmNrV9px4e7cBNw0Y64/v4UbIPKy2ccenAx4tV10/hBnwBeFe47zj4V3rwg+8haJ92Fc5L+DrN9ijZSiX90rqAAAAAElFTkSuQmCC",
  // Orca `src/shared/agent-icons/devin.png`
  "devin": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAS1BMVEVHcEwOEBUOEBX///8OEBUOEBUOEBUOEBUOEBUOEBUAAAMGCQ8mKCtUVVf7+/zw8PFAQUOhoaLQ0NDe39+0tLVrbG6Sk5SGh4h8fX/5B65SAAAACnRSTlMAmv//NfyczF4i3263WgAAAaBJREFUWIXNl+2ugyAMhh045+oXioL3f6UHRJ0KBKQ7yd5fy2IfKLSlzbJdZfEkUXoWZWYpf8UZb3rlZ/vHPXOtx8H8fXP5dRPv3T7FXGsjJK2/7CHZ/03LOeTp9oTkGAe0tBMYe0JU/OEAZVbgAEUWGf8+PZFHoA7hnwAVKCEAUI90YFAlAgAE1RpJxCYcAJg6atTK8CZsAAz0I05CBAtQ1fSoJuSFA9D+JKDynmYIIBcAEFF7thICdDokYVb/9e7QDN0C7WQzc/NrciEccdBTnzizCa5IZFsodQO/IGyCA6AycQnmblbeT2eAfauebATRmkO7OBQL0Ahz88DSAcYfkujCxKVxQSYAKnMPvFHbYO19AJBx/XwYB0pvA0AeFj2vr2LR+jwYyrSfxVriRFQoX5KprXUy6WDwlNgQQJh0rsfGUxGiC4qvMv1kTQxcfAhA4FgDuvr2w6LOS+xO9OHX0fm4rrEc9T57spFxTw2NBKh8ZqgGQyOizL/RI6HbPHSjiW510c02vt1HDxzokQc/dOHHPvTgiR99vzB8p4//fwLlLMybayB1AAAAAElFTkSuQmCC",
  // Orca `src/shared/agent-icons/grok.png`
  "grok": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAaVBMVEX///8AAABjY2M2Njb4+Pjy8vL7+/stLS0wMDCrq6tfX1+SkpKoqKiysrJPT0+EhITr6+vY2NjNzc0+Pj4fHx/l5eUoKCiMjIwMDAx7e3vExMSioqK9vb1XV1dGRkZpaWkVFRVxcXGamprh3+DVAAABoElEQVRYhe1V2ZaDIAwtreBSq9aKu7X1/z9yZAlgB1vry5wzh/sWws0lIYHDwcHB4a9B42w/2WvTAKFwJxtfIsRx3sPO4rtg3zq8RzsR7Dq97hBvR8FGSU++Z2dTKelPmzjBnsAKPT9KNprsmZOn9Ae2u7340lvE60dsQeLy4sATePxX1xJZAjmaeeAK6OV7OsMZtqoqaXrdbSl8/pDbO24SiIhQtVbdF3ii2A2vdKzo0RdTE849yjNo4dqRn2+nz7jy49NByU/8aO1XQQ46+Ttldl8s7+YDcl/xjeOUm8enUfQbl8eLaJ/la8WH94KoKdzwAqjOQTUvfsqjhLD4qZb0rvgDU7ueZlnWBPQkl9O3/F7RUcXszpCFyoi62JFqfs/s7GHKquhrQ+Ulmg8qIBuwBQz5jda5ooW+PV3sHFb5FwD99bC0RK7lIyZQlQHDTYUdPTPe9KZ8z9kkehQUCibrQUsMy5YI9b6G2UN5MgCtxWVhyGuzJTrNt90zgSeZdyL1TSmRf3KUiH7lJk8YCbd4WSphDc2O78XBwcHhX+MHkowR/Jk9Ot8AAAAASUVORK5CYII=",
  // Orca `src/shared/agent-icons/autohand.png`
  "autohand": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAMAAABEpIrGAAAAbFBMVEX///8aGhoZGRmOjo7z8/MdHR329vZdXV1wcHCFhYUXFxdQUFD7+/shISHQ0NAxMTFKSko+Pj6kpKRkZGTm5ube3t4wMDCVlZU3NzcpKSmpqamxsbHu7u7Y2NjCwsJzc3N8fHy9vb1YWFiIiIiKvJUVAAABPklEQVQ4jcVT2ZKDIBBkBhUvVETFMzHJ///jDpDUuiXW1j7tPCjYLXN0w5iLuwQABN2xcCR3QCSKuCJ0BREQ4zHNqhDep7HFcYphaNroTFgazAmXLk8ROIMPVCDm0uWRS3kiGGkJ9DfhMJoTXlYT2C4n2yk8AynKuailbNJGQqx4sM1l3+dqbVOh5stZJfRY+yi5wP8xfi0p+yz6qg/qOL/ft3QctTmL8IlN22ErHlDaV2JGJ2T91ql7cPM4TjTZyTCWolpXj5iGsWijiAvhlSm5lxpRbLTl1sEwPWr78kcs3pPklhsJ8vSbxoqP7yStoo85Qk2E7entEx8JzFgGTGllLYz+iB8E1hYYD2JxFUl7R9xNOhDYwrW5uVWkPC6/i/S9JB9luEsBLy500IAscg3WV3OlWDOts/Ua/1N8AbgODVNVEhgZAAAAAElFTkSuQmCC",
};
// The names Poly gives the agents it knows (`src/providers.ts`), for a mark's title and a tile's letter.
const NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', cursor: 'Cursor', kiro: 'Kiro CLI', opencode: 'OpenCode',
  'github-copilot-cli': 'GitHub Copilot CLI', 'pi-acp': 'Pi', kilo: 'Kilo', hermes: 'Hermes Agent', devin: 'Devin',
  autohand: 'Autohand Code', junie: 'Junie', sigit: 'siGit Code', dsh: 'DeepSeek Harness', grok: 'Grok Build' };
// Each logo is an `svg.agent-logo` holding its agent's id, so Settings' choice of colour marks reaches it (`styles.css`).
const svg = (box, size, agent) => {
  const node = document.createElementNS(NS, 'svg');
  for (const [key, value] of [['viewBox', box], ['width', size], ['height', size], ['aria-hidden', 'true'], ['focusable', 'false'],
    ['class', 'agent-logo'], ['data-agent', agent]]) node.setAttribute(key, String(value));
  return node;
};
// The initial on a tile, as Orca's `AgentLetterIcon`: the text's colour at a fifth behind the letter.
function tile(letter, size, agent) {
  const node = svg('0 0 14 14', size, agent);
  const back = document.createElementNS(NS, 'rect');
  for (const [key, value] of [['width', 14], ['height', 14], ['rx', 3], ['fill', 'currentColor'], ['fill-opacity', .2]]) back.setAttribute(key, String(value));
  const text = document.createElementNS(NS, 'text');
  for (const [key, value] of [['x', 7], ['y', 10.5], ['text-anchor', 'middle'], ['font-size', 8.5], ['font-weight', 700], ['fill', 'currentColor'],
    ['font-family', 'system-ui, -apple-system, sans-serif']]) text.setAttribute(key, String(value));
  text.textContent = letter;
  node.append(back, text);
  return node;
}
export const agentName = (id, name = '') => name || NAMES[id] || String(id || '');
export function agentLogo(id, size = 14, name = '') {
  const key = String(id || '');
  const agent = key.replace(/[^\w-]/g, '');
  const vector = VECTORS[key];
  if (vector) {
    const node = svg(vector.box, size, agent);
    for (const part of vector.paths) {
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', part.d);
      path.setAttribute('fill', part.fill || 'currentColor');
      if (part.opacity) path.setAttribute('fill-opacity', part.opacity);
      if (part.rule) { path.setAttribute('fill-rule', part.rule); path.setAttribute('clip-rule', part.rule); }
      node.append(path);
    }
    return node;
  }
  if (PICTURES[key]) {
    // A picture inside the same `svg`, so it takes the same choice of marks as the drawn ones.
    const node = svg('0 0 64 64', size, agent);
    const image = document.createElementNS(NS, 'image');
    for (const [attr, value] of [['href', PICTURES[key]], ['width', 64], ['height', 64]]) image.setAttribute(attr, String(value));
    node.append(image);
    return node;
  }
  return tile((agentName(key, name).trim()[0] || '?').toUpperCase(), size, agent);
}
export function agentMark(id, name = '') {
  const key = String(id || '').replace(/[^\w-]/g, '');
  const node = document.createElement('span');
  node.className = `agent-mark agent-${key}`;
  node.title = agentName(id, name);
  node.setAttribute('aria-hidden', 'true');
  node.append(agentLogo(id, 14, name));
  return node;
}
