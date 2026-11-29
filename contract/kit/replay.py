#!/usr/bin/env python3
"""A client of agentic/1 written from the schema file alone.

This file imports nothing but the Python standard library and reads nothing of the SDK but
what is published in contract/: the schema, the vectors and the transcripts. It exists to
show that those are enough to write a client in another language, and to be copied by
whoever writes the next one.

    python3 contract/kit/replay.py --ae "node packages/cli/dist/cli.js"
    python3 contract/kit/replay.py --ae ae --grease 7

It does three things:

1. checks contract/vectors/validate.json against its own validator for the schema's
   keyword profile (tolerant, as a client reads; strict, as a server reads);
2. checks contract/vectors/read.json against its own tolerant reader;
3. replays every transcript in contract/transcripts/ against a real `ae serve --stdio` and
   compares what the server says with what it said when the transcript was recorded.

Without --grease the comparison is exact unless --tolerant is given. With --grease the
server adds properties the schema does not have to every response, and the comparison is
between what a client reads from each line.

Exit status: 0 when everything passed, 1 when something did not, 2 for a usage error.
"""

import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading

MAX_SAFE = 9007199254740991
REF_PREFIX = "#/$defs/"
UNPROMISED = ("experimental", "unstable")
ROOT_MARK = "@ROOT@"
TRANSCRIPT_TIMEOUT_S = 180

# --------------------------------------------------------------------------------------
# JSON values. Python folds three JSON types together (True == 1 == 1.0); the contract
# does not, so equality and typing are spelled out here.


def json_type(value):
    """The JSON type of a value, with `integer` kept apart from `number`."""
    if value is None:
        return "null"

    if isinstance(value, bool):
        return "boolean"

    if isinstance(value, int):
        return "integer" if abs(value) <= MAX_SAFE else "number"

    if isinstance(value, float):
        # 1.0 and 1e2 are integers: what a number is does not depend on how it was written.
        whole = value.is_integer() and abs(value) <= MAX_SAFE

        return "integer" if whole else "number"

    if isinstance(value, str):
        return "string"

    return "array" if isinstance(value, list) else "object"


def same(left, right):
    """Deep equality of two JSON values, with a boolean never equal to a number."""
    if isinstance(left, bool) or isinstance(right, bool):
        return isinstance(left, bool) and isinstance(right, bool) and left == right

    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(same(left[key], right[key]) for key in left)

    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(same(a, b) for a, b in zip(left, right))

    if isinstance(left, (dict, list)) or isinstance(right, (dict, list)):
        return False

    return left == right


def matches_type(wanted, actual):
    return wanted == actual or (wanted == "number" and actual == "integer")


# --------------------------------------------------------------------------------------
# JSON Pointer.


def pointer(path, key):
    return path + "/" + str(key).replace("~", "~0").replace("/", "~1")


def pointer_keys(path):
    return [key.replace("~1", "/").replace("~0", "~") for key in path.split("/")[1:]]


def step_into(container, key):
    if isinstance(container, list):
        return container[int(key)]

    return container[key]


def pointer_get(document, path):
    for key in pointer_keys(path):
        document = step_into(document, key)

    return document


def pointer_set(document, path, value):
    keys = pointer_keys(path)

    for key in keys[:-1]:
        document = step_into(document, key)

    if isinstance(document, list):
        document[int(keys[-1])] = value
    else:
        document[keys[-1]] = value


def pointer_delete(document, path):
    """Takes what `path` names out of a comparison. Something that is not there is left alone."""
    keys = pointer_keys(path)

    try:
        for key in keys[:-1]:
            document = step_into(document, key)

        if isinstance(document, dict):
            document.pop(keys[-1], None)
        elif isinstance(document, list):
            # An element is blanked, not removed: the ones after it keep their places.
            document[int(keys[-1])] = None
    except (KeyError, IndexError, ValueError, TypeError):
        return


# --------------------------------------------------------------------------------------
# The schema: a validator for its keyword profile, and the tolerant reader.


class Contract:
    def __init__(self, path):
        with open(path, "rb") as handle:
            raw = handle.read()

        self.schema = json.loads(raw)
        self.defs = self.schema["$defs"]
        self.meta = self.schema["x-agentic"]
        self.digest = "sha256:" + hashlib.sha256(raw).hexdigest()
        self.patterns = {}

    def resolve(self, node):
        """Follows $ref until it reaches a node that says something itself."""
        while "$ref" in node:
            node = self.defs[node["$ref"][len(REF_PREFIX) :]]

        return node

    @staticmethod
    def unpromised(node):
        """Whether `node` is a shape whose contents the contract does not promise."""
        return node.get("x-agentic-stability") in UNPROMISED

    def result_def(self, method):
        row = self.meta["methods"].get(method)

        return row["result"] if row else None

    # ---- choosing a member of a oneOf ----

    def choose(self, union, value):
        """('member', node), ('unknown', discriminator, tag) or ('none',)."""
        members = union["oneOf"]
        discriminator = union.get("x-agentic-discriminator")
        actual = json_type(value)

        # Without a discriminator the members differ by JSON type, so the type picks one.
        if discriminator is None:
            for member in members:
                wanted = self.resolve(member).get("type")

                if isinstance(wanted, str) and matches_type(wanted, actual):
                    return ("member", member)

            return ("none",)

        if actual != "object":
            return ("none",)

        tag = value.get(discriminator)

        if not isinstance(tag, (str, bool)):
            return ("none",)

        for member in members:
            pinned = self.resolve(member).get("properties", {}).get(discriminator, {})

            if "const" in pinned and same(pinned["const"], tag):
                return ("member", member)

        return ("unknown", discriminator, tag)

    # ---- validating ----

    def issues(self, name, value, strict=False):
        """Every (pointer, message) at which `value` is not the definition `name`."""
        found = []

        self._check({"$ref": REF_PREFIX + name}, value, "", strict, found)

        return found

    def _check(self, node, value, path, strict, found):
        node = self.resolve(node)
        actual = json_type(value)

        if "oneOf" in node:
            self._check_union(node, value, path, strict, found)

            return

        wanted = node.get("type")

        if wanted is not None:
            allowed = wanted if isinstance(wanted, list) else [wanted]

            if not any(matches_type(entry, actual) for entry in allowed):
                found.append((path, "must be %s, not %s" % (" or ".join(allowed), actual)))

                return

        # A client looks no further into a value it sends back or one it was promised
        # nothing about. A union has already matched an unpromised member by its
        # discriminator, so its JSON type and its discriminator are what was checked.
        if not strict and (node.get("x-agentic-verbatim") is True or self.unpromised(node)):
            return

        if "const" in node and not same(node["const"], value):
            found.append((path, "must be %s" % json.dumps(node["const"])))

        if "enum" in node and not any(same(entry, value) for entry in node["enum"]):
            found.append((path, "must be one of %s" % json.dumps(node["enum"])))

        if actual == "string":
            self._check_string(node, value, path, strict, found)
        elif actual in ("integer", "number"):
            if "minimum" in node and value < node["minimum"]:
                found.append((path, "must be at least %s" % node["minimum"]))

            if "maximum" in node and value > node["maximum"]:
                found.append((path, "must be at most %s" % node["maximum"]))
        elif actual == "array" and "items" in node:
            for index, item in enumerate(value):
                self._check(node["items"], item, pointer(path, index), strict, found)
        elif actual == "object":
            self._check_object(node, value, path, strict, found)

    def _check_union(self, node, value, path, strict, found):
        choice = self.choose(node, value)
        discriminator = node.get("x-agentic-discriminator")

        if choice[0] == "member":
            self._check(choice[1], value, path, strict, found)
        elif choice[0] == "unknown":
            # A member from a newer schema: a client lets it pass and cannot act on it,
            # unless the union is closed and so can never have gained one.
            if strict or "x-agentic-closed" in node:
                found.append((pointer(path, discriminator), "is not a known member"))
        elif discriminator is None:
            found.append((path, "no member of the union takes %s" % json_type(value)))
        elif json_type(value) != "object":
            found.append((path, "must be object, not %s" % json_type(value)))
        else:
            found.append((pointer(path, discriminator), "must say which member this is"))

    def _check_string(self, node, value, path, strict, found):
        # len() counts code points, which is what the contract counts.
        if "minLength" in node and len(value) < node["minLength"]:
            found.append((path, "must be at least %d characters" % node["minLength"]))

        if "maxLength" in node and len(value) > node["maxLength"]:
            found.append((path, "must be at most %d characters" % node["maxLength"]))

        if "pattern" in node and not self._pattern(node["pattern"]).search(value):
            found.append((path, "must match %s" % node["pattern"]))

        known = node.get("x-agentic-known")

        if strict and known is not None and value not in known:
            found.append((path, "is not a known value"))

    def _pattern(self, source):
        compiled = self.patterns.get(source)

        if compiled is None:
            # The profile anchors every pattern, and "$" there means the end of the string.
            # In Python "$" also matches before a final newline; "\Z" does not.
            if not (source.startswith("^") and source.endswith("$")):
                raise ValueError("a pattern outside the profile: %s" % source)

            compiled = re.compile(source[:-1] + r"\Z")
            self.patterns[source] = compiled

        return compiled

    def _check_object(self, node, value, path, strict, found):
        properties = node.get("properties", {})
        additional = node.get("additionalProperties")

        # An object that lists no properties at all is "any object", not "the empty object".
        closed = additional is False or (strict and "properties" in node)

        for key in node.get("required", []):
            if key not in value:
                found.append((pointer(path, key), "is required"))

        for key, entry in value.items():
            if key in properties:
                self._check(properties[key], entry, pointer(path, key), strict, found)
            elif isinstance(additional, dict):
                self._check(additional, entry, pointer(path, key), strict, found)
            elif closed:
                found.append((pointer(path, key), "is not a property this contract has"))

    # ---- reading ----

    def read(self, name, value, display=False):
        """`value` as a client of this schema understands it. See vectors/read.json.

        `display` reads inside a value that is sent back, too. What comes out is a copy to
        show or compare; the value to send back is the one that came.
        """
        return self._read({"$ref": REF_PREFIX + name}, value, display)

    def _read(self, node, value, display):
        node = self.resolve(node)

        # A value that is sent back (a ref) is kept whole: taking off what a newer server
        # put in it would make it a different request.
        if node.get("x-agentic-verbatim") is True and not display:
            return value

        if "oneOf" in node:
            return self._read_union(node, value, display)

        # Promised nothing about, and no union to cut it down in: it comes out whole, to
        # show and never to act on.
        if self.unpromised(node):
            return value

        if isinstance(value, str):
            known = node.get("x-agentic-known")
            fallback = node.get("x-agentic-unknown")
            unknown = known is not None and value not in known

            return fallback if unknown and isinstance(fallback, str) else value

        if isinstance(value, list):
            items = node.get("items")

            return [self._read(items, item, display) for item in value] if items else value

        if not isinstance(value, dict):
            return value

        properties = node.get("properties")
        additional = node.get("additionalProperties")
        entry_schema = additional if isinstance(additional, dict) else None

        # No properties and no entry schema: "any object", and all of it is data.
        if properties is None and entry_schema is None:
            return value

        read = {}

        for key, entry in value.items():
            if properties is not None and key in properties:
                read[key] = self._read(properties[key], entry, display)
            elif entry_schema is not None:
                read[key] = self._read(entry_schema, entry, display)

        return read

    def _read_union(self, union, value, display):
        choice = self.choose(union, value)

        if choice[0] == "unknown":
            return {choice[1]: choice[2]}

        if choice[0] == "none":
            return value

        discriminator = union.get("x-agentic-discriminator")
        member = self.resolve(choice[1])

        # Known by name and promised nothing about: read like a member this file lacks.
        # What is inside one may have changed by the time a newer server sends it.
        if self.unpromised(member) and discriminator is not None:
            return {discriminator: value[discriminator]}

        return self._read(choice[1], value, display)

    def read_response(self, response, method, display=False):
        """A response line as a client reads it: the envelope, then the result by method."""
        read = self.read("Response", response, display)
        result_def = self.result_def(method) if method else None

        if read.get("ok") is True and result_def is not None:
            read["result"] = self.read(result_def, response["result"], display)

        return read


# --------------------------------------------------------------------------------------
# Vectors.


class Failure(Exception):
    pass


def check_validate_case(contract, case):
    for mode in ("tolerant", "strict"):
        issues = contract.issues(case["def"], case["value"], strict=(mode == "strict"))

        if case[mode] != (len(issues) == 0):
            verdict = "accepted" if not issues else "rejected (%s)" % issues[0][1]

            raise Failure("%s: %s, and the vector says otherwise" % (mode, verdict))

        if issues and "at" in case and case["at"] not in [path for path, _ in issues]:
            raise Failure("%s: no issue at %r, only at %r" % (mode, case["at"], issues[0][0]))


def check_read_case(contract, case):
    read = contract.read(case["def"], case["value"], case.get("display", False))

    if not same(read, case["reads"]):
        raise Failure("read as %s" % json.dumps(read))


def run_vectors(contract, directory, report):
    checkers = {"validate": check_validate_case, "read": check_read_case}

    for name in sorted(os.listdir(directory)):
        if not name.endswith(".json"):
            continue

        with open(os.path.join(directory, name), encoding="utf-8") as handle:
            vectors = json.load(handle)

        checker = checkers.get(vectors.get("kind"))

        if vectors.get("vectors") != contract.meta["schema"] or checker is None:
            report.failed("vectors/%s" % name, "not a kind of vector file this kit knows")

            continue

        for case in vectors["cases"]:
            label = "vectors/%s: %s" % (name, case["name"])

            try:
                checker(contract, case)
                report.passed(label, quiet=True)
            except Failure as failure:
                report.failed(label, str(failure))


# --------------------------------------------------------------------------------------
# Transcripts.


def map_strings(value, old, new):
    """Replaces `old` with `new` in every string of a JSON value, keys excepted."""
    if isinstance(value, str):
        return value.replace(old, new)

    if isinstance(value, list):
        return [map_strings(entry, old, new) for entry in value]

    if isinstance(value, dict):
        return {key: map_strings(entry, old, new) for key, entry in value.items()}

    return value


def materialize(fixture):
    """A private copy of the fixture, with @ROOT@ in any file made real."""
    # realpath: on macOS the temp dir is a symlink, and the server reports canonical paths.
    root = os.path.realpath(tempfile.mkdtemp(prefix="agentic-kit-"))

    shutil.copytree(fixture, root, dirs_exist_ok=True)

    for directory, _, names in os.walk(root):
        for name in names:
            path = os.path.join(directory, name)

            with open(path, "rb") as handle:
                data = handle.read()

            if ROOT_MARK.encode() in data:
                with open(path, "wb") as handle:
                    handle.write(data.replace(ROOT_MARK.encode(), root.encode()))

    return root


GREASE_PREFIX = "x-grease-"


def is_grease_action(value):
    """An action a greased server added: its id and its effect kind are both grease."""
    if not isinstance(value, dict) or not isinstance(value.get("effect"), dict):
        return False

    marks = (value.get("id"), value["effect"].get("kind"))

    return all(isinstance(mark, str) and mark.startswith(GREASE_PREFIX) for mark in marks)


def drop_grease_actions(value):
    """Takes out the actions a greased server added to a list, and nothing else.

    A transcript points into lists by position. What is left is as it arrived, the grease
    inside a ref included: that goes back.
    """
    if isinstance(value, list):
        return [drop_grease_actions(entry) for entry in value if not is_grease_action(entry)]

    if isinstance(value, dict):
        return {key: drop_grease_actions(entry) for key, entry in value.items()}

    return value


def drop_seals(value):
    """Takes the seal off every ref in a copy that is only compared.

    A greased server seals over its grease, so its seals are not the recorded ones.
    """
    if isinstance(value, list):
        for entry in value:
            drop_seals(entry)
    elif isinstance(value, dict):
        ref = value.get("ref")

        if value.get("kind") == "invoke" and isinstance(ref, dict):
            ref.pop("seal", None)

        for entry in value.values():
            drop_seals(entry)


def load_transcript(path):
    with open(path, encoding="utf-8") as handle:
        lines = [json.loads(line) for line in handle if line.strip()]

    return lines[0], lines[1:]


class Replay:
    """One transcript against one server process."""

    def __init__(self, contract, options, header, steps, root):
        self.contract = contract
        self.options = options
        self.header = header
        self.steps = steps
        self.root = root
        self.variables = {}
        self.methods = {}
        self.server = None
        self.env = dict(os.environ)
        self.env.update(self.real(header.get("env", {})))

    def real(self, value):
        return map_strings(value, ROOT_MARK, self.root)

    def run(self):
        for argv in self.real(self.header.get("setup", [])):
            done = subprocess.run(self.options.ae + argv, env=self.env, capture_output=True)

            if done.returncode != 0:
                raise Failure("setup %r failed: %s" % (argv, done.stderr.decode(errors="replace")))

        argv = self.options.ae + ["serve", "--stdio"] + self.real(self.header.get("args", []))

        if self.options.grease is not None:
            argv.append("--grease=%d" % self.options.grease)

        self.server = subprocess.Popen(
            argv,
            env=self.env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )

        # A server that stops answering must not hang the kit: readline() then sees the end.
        watchdog = threading.Timer(TRANSCRIPT_TIMEOUT_S, self.server.kill)

        watchdog.start()

        try:
            for index, step in enumerate(self.steps):
                kind = next(iter(step))

                try:
                    getattr(self, "step_" + kind)(step)
                except AttributeError:
                    raise Failure("step %d: %r is not a step this kit knows" % (index + 1, kind))
                except Failure as failure:
                    raise Failure("step %d (%s): %s" % (index + 1, kind, failure))
        finally:
            watchdog.cancel()
            self.server.kill()
            self.server.wait()

    def write(self, data):
        try:
            self.server.stdin.write(data)
            self.server.stdin.flush()
        except (BrokenPipeError, ValueError):
            # The server has stopped reading. What it wrote on the way out is the answer.
            pass

    def step_send(self, step):
        request = json.loads(json.dumps(step["send"]))

        # Shortest pointer first: a whole ref is in place before a token is added to it. A
        # copy each time, so what was captured stays as it arrived for the next use.
        for path, name in sorted(step.get("use", {}).items(), key=lambda use: len(use[0])):
            pointer_set(request, path, json.loads(json.dumps(self.variables[name])))

        self.methods[json.dumps(request["id"])] = request["method"]
        self.write(json.dumps(request).encode() + b"\n")

    def step_sendText(self, step):
        self.write(step["sendText"].encode())

    def step_sendHex(self, step):
        self.write(bytes.fromhex(step["sendHex"]))

    def step_write(self, step):
        with open(os.path.join(self.root, step["write"]), "w", encoding="utf-8") as handle:
            handle.write(step["text"])

    def step_close(self, _step):
        try:
            self.server.stdin.close()
        except BrokenPipeError:
            pass

    def step_recv(self, step):
        line = self.server.stdout.readline()

        if not line:
            raise Failure("the server closed its output; a response was expected")

        response = json.loads(line)
        method = self.methods.get(json.dumps(response.get("id")))

        self.hold_to_schema(response, method)

        if self.options.grease is not None:
            response = drop_grease_actions(response)

        for name, path in step.get("capture", {}).items():
            # A copy: the comparison below takes ignored values out of the response, and what
            # was captured has to go back exactly as it arrived.
            try:
                self.variables[name] = json.loads(json.dumps(pointer_get(response, path)))
            except (KeyError, IndexError, ValueError, TypeError):
                raise Failure("nothing to capture at %s in %s" % (path, json.dumps(response)))

        expected = self.real(step["recv"])

        # Compared as a client sees it. The refs inside are read too, on this copy only: the
        # ones captured above are whole, and those are the ones that go back.
        if not self.options.exact:
            response = self.contract.read_response(response, method, display=True)
            expected = self.contract.read_response(expected, method, display=True)

            drop_seals(response)
            drop_seals(expected)

        for path in step.get("ignore", []):
            pointer_delete(response, path)
            pointer_delete(expected, path)

        if not same(response, expected):
            raise Failure(
                "the server said\n    %s\n  the transcript has\n    %s"
                % (json.dumps(response), json.dumps(expected))
            )

    def hold_to_schema(self, response, method):
        """Every line is a Response; a result is what its method returns; hello is honest."""
        strict = self.options.exact
        result_def = self.contract.result_def(method) if method else None
        issues = self.contract.issues("Response", response, strict)

        if not issues and response["ok"] and result_def:
            issues = self.contract.issues(result_def, response["result"], strict)

        if issues:
            raise Failure("not in the schema: %s %s" % issues[0])

        if response["ok"] and method == "hello":
            said = response["result"]["contract"]
            mine = {
                "id": self.contract.schema["$id"],
                "revision": self.contract.meta["revision"],
                "digest": self.contract.digest,
            }

            if not all(same(said[key], mine[key]) for key in mine):
                raise Failure("the server speaks %s; this schema file is %s" % (said, mine))

    def step_exit(self, step):
        extra = self.server.stdout.readline()

        if extra:
            raise Failure("a line nobody expected: %s" % extra[:300].decode(errors="replace"))

        code = self.server.wait()

        if code != step["exit"]:
            raise Failure("the server exited %s, not %s" % (code, step["exit"]))


def run_transcripts(contract, directory, options, report):
    fixture = os.path.join(directory, "fixture")

    for name in sorted(os.listdir(directory)):
        if not name.endswith(".ndjson"):
            continue

        label = "transcripts/%s" % name
        header, steps = load_transcript(os.path.join(directory, name))
        lacking = [tool for tool in header.get("requires", []) if shutil.which(tool) is None]

        if options.only and header["name"] not in options.only:
            continue

        if lacking:
            report.skipped(label, "%s is not installed" % lacking[0])

            continue

        root = materialize(fixture)

        try:
            Replay(contract, options, header, steps, root).run()
            report.passed(label)
        except Failure as failure:
            report.failed(label, str(failure))
        finally:
            shutil.rmtree(root, ignore_errors=True)


# --------------------------------------------------------------------------------------


class Report:
    def __init__(self):
        self.counts = {"ok": 0, "FAILED": 0, "skipped": 0}

    def _note(self, verdict, label, detail="", quiet=False):
        self.counts[verdict] += 1

        if not quiet:
            print("%s %s%s" % (verdict, label, ("\n  " + detail) if detail else ""))

    def passed(self, label, quiet=False):
        self._note("ok", label, quiet=quiet)

    def failed(self, label, detail):
        self._note("FAILED", label, detail)

    def skipped(self, label, detail):
        self._note("skipped", label, detail)


def main(argv):
    contract_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    parser = argparse.ArgumentParser(description="Check a server against the agentic/1 kit.")

    parser.add_argument("--schema", default=os.path.join(contract_dir, "agentic-1.schema.json"))
    parser.add_argument("--vectors", default=os.path.join(contract_dir, "vectors"))
    parser.add_argument("--transcripts", default=os.path.join(contract_dir, "transcripts"))
    parser.add_argument("--ae", default="ae", help='the server command, e.g. "node dist/cli.js"')
    parser.add_argument("--grease", type=int, help="start the server with --grease=N")
    parser.add_argument("--tolerant", action="store_true", help="compare as a client reads")
    parser.add_argument("--only", action="append", help="replay only this transcript")
    parser.add_argument("--no-transcripts", action="store_true", help="check the vectors only")

    options = parser.parse_args(argv)

    options.ae = shlex.split(options.ae)
    options.exact = options.grease is None and not options.tolerant

    contract = Contract(options.schema)
    report = Report()

    run_vectors(contract, options.vectors, report)

    if not options.no_transcripts:
        run_transcripts(contract, options.transcripts, options, report)

    counts = report.counts

    print(
        "kit: %d passed, %d failed, %d skipped"
        % (counts["ok"], counts["FAILED"], counts["skipped"])
    )

    return 1 if counts["FAILED"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
