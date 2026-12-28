"use strict"

const TEXT_ROWS = 32
const TEXT_COLS = 80
const CW = 9
const CH = 15
const TAB_SIZE = 8

// PLOT uses the resolution of the TSVM, and gets stretched to cover the same area as the text
const PIXEL_WIDTH = 560
const PIXEL_HEIGHT = 448

const CR = 0x0D
const LF = 0x0A
const TAB = 0x09
const BS = 0x08
const BEL = 0x07
const ESC = 0x1B

// what keyQueue contains besides the characters
const KEY_UP = "ArrowUp"
const KEY_DOWN = "ArrowDown"
const KEY_LEFT = "ArrowLeft"
const KEY_RIGHT = "ArrowRight"
const KEY_HOME = "Home"
const KEY_END = "End"
const KEY_DELETE = "Delete"
const KEY_CLEARLINE = "ClearLine"
const EDITING_KEYS = [KEY_UP, KEY_DOWN, KEY_LEFT, KEY_RIGHT, KEY_HOME, KEY_END, KEY_DELETE]

const DEFAULT_FORE = 253
const DEFAULT_BACK = 255 // transparent

const MEM_SIZE = 65536
const SLICE_MS = 8 // the interpreter gives way to the browser this often
const MAX_CALL_DEPTH = 40000 // one call of a BASIC function takes 5 or so
const HISTORY_SIZE = 100
const FILE_PREFIX = "terranbasic:/home/basic/"

///////////////////////////////////////////////////////////////////////////////////////////////////
// Code page
///////////////////////////////////////////////////////////////////////////////////////////////////

// The interpreter only sees character codes 0..255, which are the positions on hp2640.png. The font is the code page 437,
// save for the two checkboxes and the last one which is the cursor.
const CODEPAGE_HIGH =
    "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥☐☑" +
    "áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
    "└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
    "αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■▁"

/** Unicode to codepage. Characters that are not on the font will be replaced with `unmapped` */
function toCodepage(string, unmapped) {
    let out = ""
    for (let c of string.normalize("NFC")) {
        let k = CODEPAGE_HIGH.indexOf(c)
        out += (c < "\x7F") ? c : (c == "\xA0") ? " " : (k >= 0) ? String.fromCharCode(128 + k) : unmapped
    }
    return out
}

function fromCodepage(string) {
    return string.replace(/[\x80-\xFF]/g, c => CODEPAGE_HIGH[c.charCodeAt(0) - 128])
}

///////////////////////////////////////////////////////////////////////////////////////////////////
// Terminal
///////////////////////////////////////////////////////////////////////////////////////////////////

function createNewTerminal(onchange) {
    let newBuffer = (fill) => Array.from({ length: TEXT_ROWS }, () => Array.from({ length: TEXT_COLS }, () => fill))

    return {
        textbuffer: newBuffer(0),
        fgbuffer: newBuffer(DEFAULT_FORE),
        bgbuffer: newBuffer(DEFAULT_BACK),
        cursorY: 0,
        cursorX: 0,
        showcursor: true,
        ttyFore: DEFAULT_FORE,
        ttyBack: DEFAULT_BACK,

        ttyEscState: "INITIAL",
        ttyEscArguments: "",

        cls: function() {
            this.eraseCells(0, TEXT_ROWS * TEXT_COLS)
            this.setCursorPos(0, 0)
        },
        /** erases a range of characters, `from` inclusive, `to` exclusive */
        eraseCells: function(from, to) {
            for (let i = from; i < to; i++)
                this.putChar(i % TEXT_COLS, (i / TEXT_COLS)|0, 0)
        },
        setCursorPos: function(x, y) {
            let newx = x
            let newy = y

            if (newx >= TEXT_COLS) {
                newx = 0
                newy += 1
            }
            else if (newx < 0) {
                newx = 0
            }

            if (newy < 0) {
                newy = 0 // DON'T SCROLL when cursor goes ABOVE the screen
            }
            else if (newy >= TEXT_ROWS) {
                this.scrollUp(newy - TEXT_ROWS + 1)
                newy = TEXT_ROWS - 1
            }

            this.cursorX = newx
            this.cursorY = newy
            onchange()
        },
        /** new lines are added at the bottom */
        scrollUp: function(size) {
            for (let k = 0; k < Math.min(size, TEXT_ROWS); k++) {
                [[this.textbuffer, 0], [this.fgbuffer, this.ttyFore], [this.bgbuffer, this.ttyBack]].forEach(([buffer, fill]) => {
                    buffer.push(buffer.shift().fill(fill))
                })
            }
            onchange()
        },
        /** new lines are added at the top */
        scrollDown: function(size) {
            for (let k = 0; k < Math.min(size, TEXT_ROWS); k++) {
                [[this.textbuffer, 0], [this.fgbuffer, this.ttyFore], [this.bgbuffer, this.ttyBack]].forEach(([buffer, fill]) => {
                    buffer.unshift(buffer.pop().fill(fill))
                })
            }
            onchange()
        },
        writeOut: function(char) {
            let printable = this.acceptChar(char) // this function processes the escape codes and CRLFs

            if (printable) {
                this.putChar(this.cursorX, this.cursorY, char)
                this.setCursorPos(this.cursorX + 1, this.cursorY) // should automatically wrap and advance a line for out-of-bound x-value
            }
        },
        putChar: function(x, y, text) {
            this.textbuffer[y][x] = text
            this.fgbuffer[y][x] = this.ttyFore
            this.bgbuffer[y][x] = this.ttyBack
            onchange()
        },
        insertTab: function() {
            this.setCursorPos(((this.cursorX / TAB_SIZE|0) + 1) * TAB_SIZE, this.cursorY)
        },
        crlf: function() {
            this.setCursorPos(0, this.cursorY + 1)
        },
        backspace: function() {
            this.setCursorPos(this.cursorX - 1, this.cursorY)
            this.putChar(this.cursorX, this.cursorY, 0x20)
        },
        /**
         * ONLY accepts a character to either process the escape sequence, or say the input character is allowed to print.
         *
         * @param char Int
         * @return true if character should be printed as-is
         */
        acceptChar: function(char) {
            switch (this.ttyEscState) {
                case "INITIAL": {
                    switch (char) {
                        case ESC: this.ttyEscState = "ESC"; break
                        case LF: this.crlf(); break
                        case BS: this.backspace(); break
                        case TAB: this.insertTab(); break
                        case BEL: ringBell(); break
                    }
                    return char >= 0x20
                }
                case "ESC": {
                    let c = String.fromCharCode(char)
                    this.ttyEscState = (c == "[") ? "CSI" : "INITIAL"
                    this.ttyEscArguments = ""
                    if (c == "c") this.sgr([0])
                    return c != "[" && c != "c"
                }
                case "CSI": {
                    let c = String.fromCharCode(char)
                    if (/[0-9;?]/.test(c)) {
                        this.ttyEscArguments += c
                        return false
                    }
                    this.ttyEscState = "INITIAL"
                    return !this.executeCSI(c, this.ttyEscArguments)
                }
            }
        },
        /** @return true if the sequence is recognised */
        executeCSI: function(command, argstr) {
            if (argstr.startsWith("?")) {
                if (argstr != "?25" || (command != "h" && command != "l")) return false
                this.showcursor = (command == "h")
                onchange()
                return true
            }

            let args = argstr.split(";").map(it => it|0)
            let n = args[0] || 1
            let cursor = this.cursorY * TEXT_COLS + this.cursorX
            let lineStart = this.cursorY * TEXT_COLS
            let screenEnd = TEXT_ROWS * TEXT_COLS

            switch (command) {
                case "A": this.setCursorPos(this.cursorX, this.cursorY - n); break
                case "B": this.setCursorPos(this.cursorX, Math.min(this.cursorY + n, TEXT_ROWS - 1)); break
                case "C": this.setCursorPos(this.cursorX + n, this.cursorY); break
                case "D": this.setCursorPos(this.cursorX - n, this.cursorY); break
                case "E": this.setCursorPos(0, this.cursorY + n); break
                case "F": this.setCursorPos(0, this.cursorY - n); break
                case "G": this.setCursorPos(n - 1, this.cursorY); break
                case "H": this.setCursorPos((args[1] || 1) - 1, n - 1); break
                case "J":
                    if (args[0] == 0) this.eraseCells(cursor, screenEnd)
                    else if (args[0] == 1) this.eraseCells(0, cursor + 1)
                    else this.cls()
                    break
                case "K":
                    this.eraseCells((args[0] == 0) ? cursor : lineStart, (args[0] == 1) ? cursor + 1 : lineStart + TEXT_COLS)
                    break
                case "S": this.scrollUp(n); break
                case "T": this.scrollDown(n); break
                case "m": this.sgr(args); break
                default: return false
            }
            return true
        },
        sgr: function(args) {
            const palette = [240,211,61,230,49,219,114,254] // black, red, green, yellow, blue, magenta, cyan, white

            if (args[0] == 38 && args[1] == 5) this.ttyFore = args[2] & 255
            else if (args[0] == 48 && args[1] == 5) this.ttyBack = args[2] & 255
            else args.forEach(arg => {
                if (arg == 0) {
                    this.ttyFore = DEFAULT_FORE
                    this.ttyBack = DEFAULT_BACK
                }
                else if (arg == 7) [this.ttyFore, this.ttyBack] = [this.ttyBack, this.ttyFore]
                else if (arg >= 30 && arg <= 37) this.ttyFore = palette[arg - 30]
                else if (arg >= 40 && arg <= 47) this.ttyBack = palette[arg - 40]
            })
        }
    }
}

let audioContext = undefined
let bellRingsUntil = 0
function ringBell() {
    try {
        if (audioContext === undefined) audioContext = new AudioContext()
        let now = audioContext.currentTime
        if (now < bellRingsUntil) return
        bellRingsUntil = now + 0.15

        let gain = audioContext.createGain()
        gain.gain.value = 0.05
        gain.connect(audioContext.destination)
        let osc = audioContext.createOscillator()
        osc.type = "square"
        osc.frequency.value = 880
        osc.connect(gain)
        osc.start(now)
        osc.stop(bellRingsUntil)
    }
    catch (e) {
        console.log("The bell is broken: " + e)
    }
}

///////////////////////////////////////////////////////////////////////////////////////////////////
// Faux CRT
///////////////////////////////////////////////////////////////////////////////////////////////////

const PHOSPHOR = [228, 234, 255] // colour of the glyphs in hp2640.png

// The tube has only one colour: colours in the palette of the TSVM turn into how brightly the phosphor glows (0..1)
const BRIGHTNESS = Array.from({ length: 256 }, (_, i) => {
    if (i == 255) return 0 // transparent
    let [r, g, b] = (i >= 240)
        ? [i - 240, i - 240, i - 240]
        : [(i / 40|0) * 3, [0,2,4,6,9,11,13,15][(i / 5|0) % 8], [0,4,8,11,15][i % 5]]
    let luma = (r * 0.299 + g * 0.587 + b * 0.114) / 15
    // anything that isn't black has to be visible
    return (luma == 0) ? 0 : Math.min(1, 0.3 + 0.8 * luma)
})

let font = new Image()
let repaintScheduled = false
let pixelsContext = undefined

function requestRepaint() {
    if (repaintScheduled) return
    repaintScheduled = true
    requestAnimationFrame(() => {
        repaintScheduled = false
        repaint()
    })
}

function repaint() {
    if (!font.complete || font.naturalWidth == 0) return // onload will call this function again

    let ctx = document.getElementById("textlayer").getContext("2d")
    ctx.clearRect(0, 0, TEXT_COLS * CW, TEXT_ROWS * CH)

    for (let y = 0; y < TEXT_ROWS; y++) {
        for (let x = 0; x < TEXT_COLS; x++) {
            let code = terminal.textbuffer[y][x]
            let fore = BRIGHTNESS[terminal.fgbuffer[y][x]]
            let back = BRIGHTNESS[terminal.bgbuffer[y][x]]
            let drawGlyph = () =>
                ctx.drawImage(font, (code % 16) * CW, ((code / 16)|0) * CH, CW, CH, x * CW, y * CH, CW, CH)

            if (back > 0) {
                ctx.globalAlpha = back
                ctx.fillStyle = `rgb(${PHOSPHOR})`
                ctx.fillRect(x * CW, y * CH, CW, CH)

                // punch the glyph out of the background
                ctx.globalAlpha = 1
                ctx.globalCompositeOperation = "destination-out"
                drawGlyph()
                ctx.globalCompositeOperation = "source-over"
            }
            if (fore > 0) {
                ctx.globalAlpha = fore
                drawGlyph()
            }
        }
    }
    ctx.globalAlpha = 1

    let cursor = document.getElementById("cursor")
    cursor.style.visibility = (terminal.showcursor) ? "visible" : "hidden"
    cursor.style.left = `${terminal.cursorX / TEXT_COLS * 100}%`
    cursor.style.top = `${terminal.cursorY / TEXT_ROWS * 100}%`
}

function initTube() {
    pixelsContext = document.getElementById("pixellayer").getContext("2d")

    font.onload = function() {
        document.getElementById("cursor").getContext("2d").drawImage(font, 15 * CW, 15 * CH, CW, CH, 0, 0, CW, CH)
        requestRepaint()
    }
    font.src = "hp2640.png"
}

///////////////////////////////////////////////////////////////////////////////////////////////////
// Keyboard
///////////////////////////////////////////////////////////////////////////////////////////////////

let keyQueue = [] // character codes and KEY_*s
let wakeReader = undefined // function that resumes the interpreter waiting for a key
let terminateRequested = false
let keysDown = new Set() // KeyboardEvent.code of keys held down
let commandHistory = []

// GETKEYSDOWN returns keycodes of the libGDX, as the TSVM is built on top of it
const GDX_KEYCODES = {
    Home:3, End:123, ArrowUp:19, ArrowDown:20, ArrowLeft:21, ArrowRight:22, Comma:55, Period:56, AltLeft:57, AltRight:58,
    ShiftLeft:59, ShiftRight:60, Tab:61, Space:62, Enter:66, Backquote:68, Backspace:67, Minus:69, Equal:70,
    BracketLeft:71, BracketRight:72, Backslash:73, Semicolon:74, Quote:75, Slash:76, PageUp:92, PageDown:93, Escape:111,
    Delete:112, Insert:124, ControlLeft:129, ControlRight:130, NumpadMultiply:155, NumpadSubtract:156, NumpadAdd:157,
    NumpadDecimal:158, NumpadDivide:154, NumpadEnter:160
}
for (let k = 0; k < 10; k++) { GDX_KEYCODES["Digit"+k] = 7 + k; GDX_KEYCODES["Numpad"+k] = 144 + k }
for (let k = 0; k < 12; k++) { GDX_KEYCODES["F"+(k+1)] = 131 + k }
for (let k = 0; k < 26; k++) { GDX_KEYCODES["Key"+String.fromCharCode(65+k)] = 29 + k }

function pushKeys(keys) {
    keyQueue.push(...keys)
    if (wakeReader !== undefined) wakeReader()
}

/** Ctrl-C and the Stop button */
function terminate() {
    terminateRequested = true
    keyQueue = []
    if (wakeReader !== undefined) wakeReader()
}

/** Reads a line. Generator function, see execute()
 * @return entered string, or undefined if the user has hit Ctrl-C
 */
function* readLine(isCommand) {
    let line = [] // character codes
    let caret = 0
    let drawnLength = 0
    let originX = terminal.cursorX
    let originY = terminal.cursorY // goes negative when the beginning of the line has been scrolled out of the screen
    let historyPos = commandHistory.length
    let toCodes = (string) => Array.from(string, it => it.charCodeAt(0))

    // print function of the terminal can't be used as the line may be edited in the middle and may span multiple rows
    let redraw = () => {
        let length = Math.max(line.length, drawnLength)
        let origin = originY * TEXT_COLS + originX
        let overflow = ((origin + Math.max(length - 1, line.length)) / TEXT_COLS|0) - TEXT_ROWS + 1
        if (overflow > 0) {
            terminal.scrollUp(overflow)
            originY -= overflow
            origin -= overflow * TEXT_COLS
        }
        for (let k = Math.max(0, -origin); k < length; k++) {
            let pos = origin + k
            terminal.putChar(pos % TEXT_COLS, (pos / TEXT_COLS)|0, (k < line.length) ? line[k] : 0)
        }
        drawnLength = line.length
        let pos = Math.max(0, origin + caret)
        terminal.setCursorPos(pos % TEXT_COLS, (pos / TEXT_COLS)|0)
    }
    let replaceLine = (newline) => {
        line = newline
        caret = line.length
    }

    if (isCommand) setAtPrompt(true)
    try {
        while (true) {
            while (keyQueue.length == 0 && !terminateRequested)
                yield new Promise(resolve => { wakeReader = resolve })
            wakeReader = undefined

            let key = (terminateRequested) ? CR : keyQueue.shift()

            if (key === CR || key === LF) {
                caret = line.length
                redraw()
                terminal.crlf()
                if (terminateRequested) return undefined

                let string = String.fromCharCode(...line)
                if (isCommand && string.trim() != "" && string != commandHistory[commandHistory.length - 1])
                    commandHistory = commandHistory.concat(string).slice(-HISTORY_SIZE)
                return string
            }
            else if (key === BS) { if (caret > 0) line.splice(--caret, 1) }
            else if (key === KEY_DELETE) line.splice(caret, 1)
            else if (key === KEY_LEFT) caret = Math.max(0, caret - 1)
            else if (key === KEY_RIGHT) caret = Math.min(line.length, caret + 1)
            else if (key === KEY_HOME) caret = 0
            else if (key === KEY_END) caret = line.length
            else if (key === KEY_CLEARLINE) replaceLine([])
            else if (key === KEY_UP || key === KEY_DOWN) {
                let newPos = historyPos + ((key === KEY_UP) ? -1 : 1)
                if (isCommand && newPos >= 0 && newPos <= commandHistory.length) {
                    historyPos = newPos
                    replaceLine(toCodes(commandHistory[historyPos] || ""))
                }
            }
            else if (key >= 0x20) line.splice(caret++, 0, key)

            redraw()
        }
    }
    finally {
        if (isCommand) setAtPrompt(false)
    }
}

/* What gets the focus is an invisible <textarea> that covers the screen, as that's the only way to receive the clipboard
 * and to work with on-screen keyboards. Those may rewrite the text that has already been entered (autocorrection and
 * such), therefore keystrokes are figured out from how the content has changed.
 */
function initKeyboard() {
    let keyboard = document.getElementById("keyboard")
    let seen = ""

    let forget = () => {
        keyboard.value = ""
        seen = ""
    }

    keyboard.addEventListener("input", () => {
        let text = toCodepage(keyboard.value.replace(/\r\n?/g, "\n"), "")
        let same = 0
        while (same < text.length && text[same] == seen[same]) same++

        pushKeys(Array(seen.length - same).fill(BS))
        pushKeys(Array.from(text.slice(same), it => it.charCodeAt(0)))
        seen = text

        if (text.includes("\n")) forget()
    })
    keyboard.addEventListener("keydown", (e) => {
        keysDown.add(e.code)
        if (e.isComposing) return

        if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.code == "KeyC") {
            e.preventDefault()
            forget()
            terminate()
        }
        else if (e.ctrlKey || e.altKey || e.metaKey) return
        else if (e.key == "Enter") {
            e.preventDefault()
            forget()
            pushKeys([CR])
        }
        else if (EDITING_KEYS.includes(e.key)) {
            e.preventDefault()
            forget()
            pushKeys([e.key])
        }
        else if (e.key == "Backspace" && keyboard.value == "") pushKeys([BS])
    })
    document.addEventListener("keyup", (e) => keysDown.delete(e.code))
    keyboard.addEventListener("blur", () => keysDown.clear())
    window.addEventListener("blur", () => keysDown.clear())
}

///////////////////////////////////////////////////////////////////////////////////////////////////
// The machine
///////////////////////////////////////////////////////////////////////////////////////////////////

// The program pane and the program in the interpreter are the same thing: the interpreter takes the text before it
// executes a command, and puts it back if the command has changed the program
let editor = {
    touched: false,
    savedText: "", // what's on the pane right after the program was loaded from or saved to the user's computer
    filename: "program.bas",
    pane: function() { return document.getElementById("programinput") },
    /** @return the program if the user has changed it, undefined otherwise */
    take: function() {
        if (!this.touched) return undefined
        this.touched = false
        return toCodepage(this.pane().value, "?")
    },
    put: function(program) {
        this.pane().value = fromCodepage(program)
        this.touched = false
    },
    touch: function() { this.touched = true }
}

// Stands in for /home/basic of the TSVM. File names are case-insensitive
let files = {
    _normalise: (path) => path.trim().toLowerCase(),
    /** @return content of the file, undefined if there's no such file */
    read: function(path) {
        let name = this._normalise(path)
        let text = localStorage.getItem(FILE_PREFIX + name)
        if (text === null) text = Object.hasOwn(PROGRAMS, name) ? PROGRAMS[name] : undefined
        return (text === undefined) ? undefined : toCodepage(text, "?")
    },
    write: function(path, text) {
        localStorage.setItem(FILE_PREFIX + this._normalise(path), fromCodepage(text))
    },
    list: function() {
        let saved = Object.keys(localStorage).filter(it => it.startsWith(FILE_PREFIX)).map(it => it.slice(FILE_PREFIX.length))
        return Array.from(new Set(Object.keys(PROGRAMS).concat(saved))).sort()
    }
}

/** The interpreter calls these instead of the functions of the TSVM */
function createHost() {
    let memory = new Uint8Array(MEM_SIZE)
    let keyLatch = new Uint8Array(8)

    let sliceEnd = 0
    let ticks = 0
    let channel = new MessageChannel() // setTimeout() is too slow for this: browsers will make it wait for at least 4 ms

    let print = function(string) {
        string = `${string}`
        for (let k = 0; k < string.length; k++) {
            let code = string.charCodeAt(k)
            terminal.writeOut((code < 256) ? code : toCodepage(string[k], "?").charCodeAt(0))
        }
    }
    let println = function(string) {
        print(((string === undefined) ? "" : string) + "\n")
    }

    let noDevice = function() { throw Error("Device not connected") }

    return {
        print, println, editor, files,
        serial: { println: (s) => console.log(s), printerr: (s) => console.warn(s) },
        com: {
            sendMessage: noDevice,
            pullMessage: noDevice,
            getStatusCode: () => 0
        },
        graphics: {
            plotPixel: function(x, y, col) {
                x = Math.floor(x); y = Math.floor(y)
                pixelsContext.clearRect(x, y, 1, 1)
                pixelsContext.fillStyle = `rgba(${PHOSPHOR},${BRIGHTNESS[col & 255]})`
                pixelsContext.fillRect(x, y, 1, 1)
            },
            clearPixels: function() {
                pixelsContext.clearRect(0, 0, PIXEL_WIDTH, PIXEL_HEIGHT)
            }
        },
        sys: {
            maxmem: () => MEM_SIZE,
            read: readLine,
            poke: function(memaddr, byte) {
                if (memaddr >= 0) memory[memaddr] = byte
                else if (memaddr == -40) { // take a snapshot of the keys
                    keyLatch.fill(0)
                    keyLatch.set(Array.from(keysDown, it => GDX_KEYCODES[it] || 0).filter(it => it > 0).slice(0, 8))
                }
            },
            peek: (memaddr) => ((memaddr >= 0) ? memory[memaddr] : keyLatch[-41 - memaddr]) || 0,
            /** @return true if the interpreter has been running for too long, and must yield nextslice() */
            timesup: () => (++ticks & 15) == 0 && performance.now() > sliceEnd,
            nextslice: () => new Promise(resolve => {
                channel.port1.onmessage = () => {
                    sliceEnd = performance.now() + SLICE_MS
                    resolve()
                }
                channel.port2.postMessage(0)
            })
        },
        con: {
            clear: () => terminal.cls(),
            move: (y, x) => terminal.setCursorPos((x|0) - 1, (y|0) - 1),
            addch: (code) => terminal.putChar(terminal.cursorX, terminal.cursorY, code & 255),
            getyx: () => [terminal.cursorY + 1, terminal.cursorX + 1],
            getmaxyx: () => [TEXT_ROWS, TEXT_COLS],
            resetkeybuf: () => { keyQueue = [] },
            breakpending: () => terminateRequested,
            hitterminate: function() {
                let b = terminateRequested
                terminateRequested = false
                return b
            }
        }
    }
}

let terminal = undefined
let machine = undefined // running instance of the interpreter
let atPrompt = false // true if the interpreter is waiting for a command

/**
 * Runs a generator function that yields other generators to call them, and Promises to wait for them.
 *
 * @param isCancelled function that tells if the execution should be abandoned. Checked after every wait
 * @return true if the execution has ran to the end, false if cancelled
 */
async function execute(generator, isCancelled) {
    let callStack = [generator]
    let value = undefined // what the last call has returned...
    let error = undefined // ...or thrown

    while (callStack.length > 0) {
        let state = undefined
        try {
            let top = callStack[callStack.length - 1]
            let e = error
            error = undefined
            state = (e !== undefined) ? top.throw(e) : top.next(value)
            value = undefined
        }
        catch (e) {
            callStack.pop()
            error = e
            continue
        }

        if (state.done) {
            callStack.pop()
            value = state.value
        }
        else if (state.value instanceof Promise) {
            await state.value
            if (isCancelled()) return false
        }
        else if (callStack.length >= MAX_CALL_DEPTH)
            error = new RangeError("Maximum call stack size exceeded")
        else
            callStack.push(state.value)
    }

    if (error !== undefined) throw error
    return true
}

/** Turns on the machine and keeps it running until it gets reset */
async function boot() {
    terminal = createNewTerminal(requestRepaint)
    keyQueue = []
    wakeReader = undefined
    terminateRequested = false

    let host = createHost()
    host.graphics.clearPixels()
    if (editor.pane().value != "") editor.touch() // the program survives the reset

    let me = TerranBASIC(host)
    machine = me
    setAtPrompt(false)
    requestRepaint()

    try {
        // cancelled if someone has hit the Reset button
        let finished = await execute(me, () => machine !== me)
        if (finished) boot() // SYSTEM command
    }
    catch (e) {
        console.error(e)
        host.println(`\nThe interpreter has crashed: ${e}`)
        host.println("Hit the Reset button to restart")
    }
}

///////////////////////////////////////////////////////////////////////////////////////////////////
// Web page
///////////////////////////////////////////////////////////////////////////////////////////////////

function setAtPrompt(b) {
    atPrompt = b
    document.getElementById("button_run").disabled = !b
    document.getElementById("button_stop").disabled = b
}

function focusConsole() {
    // don't make an on-screen keyboard pop up when the user didn't ask for it
    if (window.matchMedia("(pointer: fine)").matches)
        document.getElementById("keyboard").focus({ preventScroll: true })
}

function start() {
    if (!atPrompt) return
    pushKeys([KEY_CLEARLINE, ...Array.from("RUN", it => it.charCodeAt(0)), CR])
    focusConsole()
}

function stop() {
    if (!atPrompt) terminate()
    focusConsole()
}

function reset() {
    boot()
    focusConsole()
}

function loadFile(e) {
    let file = e.target.files[0]
    e.target.value = "" // so that the same file can be chosen again
    if (file === undefined) return

    let unsaved = editor.pane().value.trim() != "" && editor.pane().value != editor.savedText
    if (unsaved && !confirm("Unsaved program will be lost, are you sure?")) return

    file.text().then(text => {
        editor.pane().value = text
        editor.savedText = editor.pane().value
        editor.filename = file.name
        editor.touch()
        focusConsole()
    })
}

function saveFile() {
    let url = URL.createObjectURL(new Blob([editor.pane().value], { type: "text/plain" }))
    let a = document.createElement("a")
    a.href = url
    a.download = editor.filename
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    editor.savedText = editor.pane().value
    focusConsole()
}

function pageinit() {
    document.getElementById("button_run").addEventListener("click", start)
    document.getElementById("button_stop").addEventListener("click", stop)
    document.getElementById("button_reset").addEventListener("click", reset)
    document.getElementById("button_loadfile").addEventListener("click", () => document.getElementById("filechooser").click())
    document.getElementById("button_savefile").addEventListener("click", saveFile)
    document.getElementById("filechooser").addEventListener("change", loadFile)
    editor.pane().addEventListener("input", () => editor.touch())

    initTube()
    initKeyboard()
    reset()
}
