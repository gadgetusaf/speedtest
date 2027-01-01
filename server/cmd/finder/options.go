package main

import (
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// An installed finder's options are kept only where the system starts it from: the unit, the
// plist or the task. Only an administrator can change those, and installing again reads them
// there. So finders installed before this was added keep theirs too.

// serviceOptions are those that an installed finder can have. All of them go through the
// same checks again as if they were typed.
var serviceOptions = []string{"-site", "-tests", "-monthly-gb", "-home", "-port", "-no-router"}

func optionName(option string) string {
	name, _, _ := strings.Cut(option, "=")
	return name
}

// withSite is all options in one list.
func withSite(site string, more []string) []string {
	if site == "" {
		return more
	}
	return append([]string{"-site=" + site}, more...)
}

var plainOption = regexp.MustCompile(`^[\w.:/=-]+$`)

// optionsText writes options so that they can be typed again.
func optionsText(options []string) string {
	var out []string
	for _, o := range options {
		if !plainOption.MatchString(o) {
			o = "'" + o + "'"
		}
		out = append(out, o)
	}
	return strings.Join(out, " ")
}

// renewed compares the options from before with those given now. `use` is what to install
// with if none were given, and `say` is what to tell about it. `loose` are options that
// others than an administrator could have changed.
func renewed(old, loose, now []string, given, fresh bool) (use, say []string) {
	known := func(o string) bool { return slices.Contains(serviceOptions, optionName(o)) }
	if !given && !fresh {
		for _, o := range old {
			if known(o) {
				use = append(use, o)
			} else {
				say = append(say, fmt.Sprintf("This version has no option %s, so that one isn't kept.", optionsText([]string{o})))
			}
		}
		if len(use) > 0 {
			say = append(say, fmt.Sprintf("Keeping the options from before: %s\nTo install without them, add -fresh.", optionsText(use)))
		}
		if len(old) == 0 && len(loose) > 0 {
			say = append(say, fmt.Sprintf("The finder from before had these options: %s\nThey aren't kept, as other programs could have changed them. If they are right, install again with them.", optionsText(loose)))
		}
		return use, say
	}
	if len(old) == 0 {
		return nil, nil
	}
	values := func(options []string) map[string]string {
		v := map[string]string{"-monthly-gb": fmt.Sprintf("-monthly-gb=%d", defaultGB), "-port": fmt.Sprintf("-port=%d", homePort)}
		for _, o := range options {
			v[optionName(o)] = o
		}
		return v
	}
	before, after := values(old), values(now)
	var dropped []string
	for _, name := range serviceOptions {
		was, is := before[name], after[name]
		switch {
		case was == "" || was == is:
		case is == "":
			dropped = append(dropped, was)
		default:
			say = append(say, fmt.Sprintf("Changed: %s is now %s", optionsText([]string{was}), optionsText([]string{is})))
		}
	}
	if len(dropped) > 0 {
		say = append(say, fmt.Sprintf("Dropped, as it was used before but not given now: %s", optionsText(dropped)))
	}
	if slices.Contains(dropped, "-home") {
		say = append(say, "Without -home, the old link for tests inside the home stops working for good.")
	}
	return nil, say
}

// afterRun is the options in a command that starts the finder.
func afterRun(words []string) ([]string, error) {
	i := slices.IndexFunc(words, func(w string) bool { return w == "run" || w == "background" })
	if i < 0 {
		return nil, errors.New("it doesn't say how the finder is started")
	}
	return slices.DeleteFunc(slices.Clone(words[i+1:]), func(w string) bool { return optionName(w) == "-dir" }), nil
}

// unitOptions reads what unit() wrote.
func unitOptions(text string) ([]string, error) {
	_, line, _ := strings.Cut(text, "\nExecStart=")
	line, _, _ = strings.Cut(line, "\n")
	var words []string
	var word []byte
	quoted := false
	for i := 0; i < len(line); i++ {
		c := line[i]
		switch {
		case i+1 < len(line) && (c == '\\' || (c == '%' || c == '$') && line[i+1] == c):
			i++
			word = append(word, line[i])
		case c == '"':
			quoted = !quoted
		case c == ' ' && !quoted:
			words, word = append(words, string(word)), nil
		default:
			word = append(word, c)
		}
	}
	return afterRun(append(words, string(word)))
}

// plistOptions reads what plist() wrote.
func plistOptions(text string) ([]string, error) {
	_, list, _ := strings.Cut(text, "<key>ProgramArguments</key>")
	list, _, ok := strings.Cut(list, "</array>")
	if !ok {
		return afterRun(nil)
	}
	var words struct {
		Words []string `xml:"string"`
	}
	if err := xml.Unmarshal([]byte(list+"</array>"), &words); err != nil {
		return nil, err
	}
	return afterRun(words.Words)
}

var (
	taskUser    = regexp.MustCompile(`<UserId>([^<]*)</UserId>`)
	taskOptions = regexp.MustCompile(`<Arguments>service ([0-9a-f]+)</Arguments>`)
)

// readTask reads what the task scheduler says about a task that task() made. Anyone may make
// tasks, but only an administrator one that runs as `account`: `sure` says that it does.
func readTask(text, account string) (options []string, sure bool, err error) {
	text = strings.ReplaceAll(text, "\x00", "") // it may be UTF-16; all that matters here is ASCII
	m := taskOptions.FindStringSubmatch(text)
	if m == nil {
		return nil, false, errors.New("the task isn't one of the finder's")
	}
	all, err := unwrapped(m[1:])
	if err != nil {
		return nil, false, err
	}
	options, err = afterRun(all)
	users := taskUser.FindAllStringSubmatch(text, -1)
	return options, len(users) == 1 && users[0][1] == account, err
}

// wrapped hides the options from the task scheduler, which gives % and $( a meaning of its own.
func wrapped(args []string) string {
	b, _ := json.Marshal(args)
	return "service " + hex.EncodeToString(b)
}

func unwrapped(args []string) (all []string, err error) {
	if len(args) != 1 {
		return nil, errors.New("this is for the task scheduler; use \"finder run\"")
	}
	b, err := hex.DecodeString(args[0])
	if err == nil {
		err = json.Unmarshal(b, &all)
	}
	if err == nil && len(all) < 2 {
		err = errors.New("too few options")
	}
	return all, err
}
