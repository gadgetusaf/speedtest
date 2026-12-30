package main

import (
	"slices"
	"strings"
)

// qrCode draws a QR code (ISO/IEC 18004) for short text, in the same way as web/qr.ts:
// bytes, error correction level M, versions 1 to 10. It is nil if the text is too long.
func qrCode(text string) [][]bool {
	version := 0
	for v := 1; v < len(qrSizes) && version == 0; v++ {
		head := 2
		if v > 9 {
			head = 3
		}
		if len(text)+head <= qrModules(v)/8-qrSizes[v].ecc*qrSizes[v].blocks {
			version = v
		}
	}
	if version == 0 {
		return nil
	}
	size := version*4 + 17
	q := &qrGrid{size: size, dark: qrRows(size), fixed: qrRows(size)}

	// Timing lines, then the squares by which a camera finds the code.
	for i := range size {
		q.set(6, i, i%2 == 0)
		q.set(i, 6, i%2 == 0)
	}
	for _, c := range [][2]int{{3, 3}, {size - 4, 3}, {3, size - 4}} {
		for y := -4; y <= 4; y++ {
			for x := -4; x <= 4; x++ {
				ring := max(x, -x, y, -y)
				q.set(c[0]+x, c[1]+y, ring != 2 && ring != 4)
			}
		}
	}
	marks := qrMarks(version)
	for _, cy := range marks {
		for _, cx := range marks {
			if cx == 6 && cy == 6 || cx == 6 && cy == size-7 || cx == size-7 && cy == 6 {
				continue
			}
			for y := -2; y <= 2; y++ {
				for x := -2; x <= 2; x++ {
					q.set(cx+x, cy+y, max(x, -x, y, -y) != 1)
				}
			}
		}
	}
	if version >= 7 {
		bits := version<<12 | qrRest(version, 0x1f25, 12)
		for i := range 18 {
			a, b := size-11+i%3, i/3
			q.set(a, b, bits>>i&1 == 1)
			q.set(b, a, bits>>i&1 == 1)
		}
	}
	q.format(0) // reserves the place

	// The data goes up and down in columns of two, from the right.
	words := qrWords([]byte(text), version)
	i := 0
	for right := size - 1; right >= 1; right -= 2 {
		if right == 6 {
			right = 5
		}
		for v := range size {
			for _, x := range []int{right, right - 1} {
				y := v
				if (right+1)&2 == 0 {
					y = size - 1 - v
				}
				if q.fixed[y][x] {
					continue
				}
				q.dark[y][x] = i < len(words)*8 && words[i>>3]>>(7-i&7)&1 == 1
				i++
			}
		}
	}

	// A pattern is laid over it; the one that is easiest to read wins.
	best, least := 0, 1<<30
	for m := range 8 {
		q.flip(m)
		q.format(m)
		if p := q.penalty(); p < least {
			best, least = m, p
		}
		q.flip(m)
	}
	q.flip(best)
	q.format(best)
	return q.dark
}

type qrGrid struct {
	size        int
	dark, fixed [][]bool
}

func qrRows(size int) [][]bool {
	rows := make([][]bool, size)
	for i := range rows {
		rows[i] = make([]bool, size)
	}
	return rows
}

func (q *qrGrid) set(x, y int, on bool) {
	if x >= 0 && y >= 0 && x < q.size && y < q.size {
		q.dark[y][x], q.fixed[y][x] = on, true
	}
}

func (q *qrGrid) format(mask int) {
	bits := (mask<<10 | qrRest(mask, 0x537, 10)) ^ 0x5412 // level M is 0
	bit := func(i int) bool { return bits>>i&1 == 1 }
	for i := range 6 {
		q.set(8, i, bit(i))
	}
	q.set(8, 7, bit(6))
	q.set(8, 8, bit(7))
	q.set(7, 8, bit(8))
	for i := 9; i < 15; i++ {
		q.set(14-i, 8, bit(i))
	}
	for i := range 8 {
		q.set(q.size-1-i, 8, bit(i))
	}
	for i := 8; i < 15; i++ {
		q.set(8, q.size-15+i, bit(i))
	}
	q.set(8, q.size-8, true)
}

func (q *qrGrid) flip(mask int) {
	for y := range q.size {
		for x := range q.size {
			if !q.fixed[y][x] && qrMask(mask, x, y) {
				q.dark[y][x] = !q.dark[y][x]
			}
		}
	}
}

func qrMask(mask, x, y int) bool {
	switch mask {
	case 0:
		return (x+y)%2 == 0
	case 1:
		return y%2 == 0
	case 2:
		return x%3 == 0
	case 3:
		return (x+y)%3 == 0
	case 4:
		return (x/3+y/2)%2 == 0
	case 5:
		return x*y%2+x*y%3 == 0
	case 6:
		return (x*y%2+x*y%3)%2 == 0
	}
	return ((x+y)%2+x*y%3)%2 == 0
}

func (q *qrGrid) penalty() (total int) {
	count := 0
	score := func(at func(i int) bool) {
		var line strings.Builder
		for i := range q.size {
			line.WriteByte("01"[b2i(at(i))])
		}
		s := line.String()
		for run := 1; len(s) > 0; s = s[run:] {
			for run = 1; run < len(s) && s[run] == s[0]; run++ {
			}
			if run >= 5 {
				total += run - 2
			}
		}
		for s = line.String(); len(s) >= 11; s = s[1:] {
			if strings.HasPrefix(s, "10111010000") || strings.HasPrefix(s, "00001011101") {
				total += 40
			}
		}
	}
	for y := range q.size {
		score(func(x int) bool { return q.dark[y][x] })
		score(func(x int) bool { return q.dark[x][y] })
		for x := range q.size {
			d := q.dark[y][x]
			count += b2i(d)
			if x > 0 && y > 0 && d == q.dark[y-1][x] && d == q.dark[y][x-1] && d == q.dark[y-1][x-1] {
				total += 3
			}
		}
	}
	all := q.size * q.size
	off := count*20 - 10*all
	return total + 10*(max(off, -off)/all)
}

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

// qrSizes is the error correction bytes per block, and the blocks, by version.
var qrSizes = [...]struct{ ecc, blocks int }{{}, {10, 1}, {16, 1}, {26, 1}, {18, 2}, {24, 2}, {16, 4}, {18, 4}, {22, 4}, {22, 5}, {26, 5}}

// qrModules is how many bits are left for data and its error correction.
func qrModules(v int) int {
	n := (16*v+128)*v + 64
	if v >= 2 {
		marks := v/7 + 2
		n -= (25*marks-10)*marks - 55
	}
	if v >= 7 {
		n -= 36
	}
	return n
}

func qrMarks(v int) []int {
	last := v*4 + 10
	switch {
	case v == 1:
		return nil
	case v < 7:
		return []int{6, last}
	}
	return []int{6, (last + 6) / 2, last}
}

// qrRest is the remainder that protects the format and version numbers.
func qrRest(value, by, bits int) int {
	r := value
	for range bits {
		r = r<<1 ^ r>>(bits-1)*by
	}
	return r
}

// qrTimes multiplies in the field that Reed-Solomon works in.
func qrTimes(a, b byte) byte {
	z := 0
	for i := 7; i >= 0; i-- {
		z = z<<1 ^ z>>7*0x11d ^ int(b>>i&1)*int(a)
	}
	return byte(z)
}

// qrCheck is the error correction for one block.
func qrCheck(data []byte, n int) []byte {
	divisor := make([]byte, n)
	divisor[n-1] = 1
	root := byte(1)
	for range n {
		for j := range divisor {
			divisor[j] = qrTimes(divisor[j], root)
			if j+1 < n {
				divisor[j] ^= divisor[j+1]
			}
		}
		root = qrTimes(root, 2)
	}
	r := make([]byte, n)
	for _, b := range data {
		f := b ^ r[0]
		r = append(r[1:], 0)
		for j, d := range divisor {
			r[j] ^= qrTimes(d, f)
		}
	}
	return r
}

func qrWords(data []byte, version int) (mixed []byte) {
	ecc, blocks := qrSizes[version].ecc, qrSizes[version].blocks
	room := qrModules(version)/8 - ecc*blocks
	// Mode "bytes" (4 bits), the length, the data, then filler.
	n := len(data)
	nibbles := []byte{4}
	if version > 9 {
		nibbles = append(nibbles, byte(n>>12), byte(n>>8&15))
	}
	nibbles = append(nibbles, byte(n>>4&15), byte(n&15))
	for _, b := range data {
		nibbles = append(nibbles, b>>4, b&15)
	}
	var bytes []byte
	for pair := range slices.Chunk(append(nibbles, 0), 2) {
		bytes = append(bytes, pair[0]<<4|pair[1])
	}
	for fill := byte(0xec); len(bytes) < room; fill ^= 0xec ^ 0x11 {
		bytes = append(bytes, fill)
	}

	small := room / blocks
	var parts, checks [][]byte
	for b := range blocks {
		long := small
		if b >= blocks-room%blocks {
			long++
		}
		parts, bytes = append(parts, bytes[:long]), bytes[long:]
		checks = append(checks, qrCheck(parts[b], ecc))
	}
	for i := range small + 1 {
		for _, p := range parts {
			if i < len(p) {
				mixed = append(mixed, p[i])
			}
		}
	}
	for i := range ecc {
		for _, c := range checks {
			mixed = append(mixed, c[i])
		}
	}
	return mixed
}

// qrText draws the code for a terminal, two rows in each line, with the empty edge that
// cameras need. With `colors` it is black on white whatever the terminal looks like;
// without, it is right for light text on a dark background.
func qrText(code [][]bool, colors bool) string {
	const edge = 2 // half of what the standard asks for, which phones are fine with
	light := func(x, y int) bool {
		x, y = x-edge, y-edge
		return x < 0 || y < 0 || y >= len(code) || x >= len(code) || !code[y][x]
	}
	var b strings.Builder
	for y := 0; y < len(code)+2*edge; y += 2 {
		if colors {
			b.WriteString("\x1b[38;5;231;48;5;16m")
		}
		for x := range len(code) + 2*edge {
			// The last line may have only an upper half.
			up, down := light(x, y), y+1 < len(code)+2*edge && light(x, y+1)
			b.WriteString([]string{" ", "▄", "▀", "█"}[2*b2i(up)+b2i(down)])
		}
		if colors {
			b.WriteString("\x1b[0m")
		}
		b.WriteString("\n")
	}
	return b.String()
}
