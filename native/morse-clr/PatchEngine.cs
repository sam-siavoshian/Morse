using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text.Json;

namespace MorseClrAgent;

public sealed class PatchEngine
{
    private readonly ConcurrentDictionary<string, HookRecord> _hooks = new();
    private int _seq;

    private sealed record HookRecord(string Id, MethodBase Target, string Mode, DateTime InstalledAt);

    public object Dispatch(string op, JsonElement args)
    {
        return op switch
        {
            "ping" => new { ok = true, runtime = System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription },
            "listAssemblies" => ListAssemblies(),
            "listTypes" => ListTypes(GetStr(args, "filter"), GetInt(args, "limit", 200)),
            "listMethods" => ListMethods(GetStr(args, "type") ?? throw new ArgumentException("type required")),
            "hookMethod" => HookMethod(
                GetStr(args, "type") ?? throw new ArgumentException("type required"),
                GetStr(args, "method") ?? throw new ArgumentException("method required"),
                GetStr(args, "mode") ?? "observe"
            ),
            "unhook" => Unhook(GetStr(args, "hookId") ?? ""),
            _ => throw new ArgumentException($"unknown CLR op: {op}"),
        };
    }

    private static string? GetStr(JsonElement el, string prop)
        => el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static int GetInt(JsonElement el, string prop, int def)
        => el.TryGetProperty(prop, out var v) && v.TryGetInt32(out var n) ? n : def;

    public object ListAssemblies()
    {
        return AppDomain.CurrentDomain.GetAssemblies()
            .Select(a => new
            {
                name = a.GetName().Name,
                version = a.GetName().Version?.ToString(),
                location = a.IsDynamic ? null : a.Location,
            })
            .ToArray();
    }

    public object ListTypes(string? filter, int limit)
    {
        var outList = new List<object>();
        foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
        {
            Type[] types;
            try { types = asm.GetTypes(); } catch { continue; }
            foreach (var t in types)
            {
                var full = t.FullName ?? t.Name;
                if (!string.IsNullOrEmpty(filter) && !full.Contains(filter, StringComparison.OrdinalIgnoreCase)) continue;
                outList.Add(new { name = full, assembly = asm.GetName().Name });
                if (outList.Count >= limit) return outList;
            }
        }
        return outList;
    }

    private static Type ResolveType(string typeName)
    {
        foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
        {
            var t = asm.GetType(typeName, throwOnError: false, ignoreCase: false);
            if (t != null) return t;
        }
        throw new InvalidOperationException($"CLR type not found: {typeName}");
    }

    public object ListMethods(string typeName)
    {
        var t = ResolveType(typeName);
        const BindingFlags flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly;
        return t.GetMethods(flags)
            .Select(m => new
            {
                name = m.Name,
                returnType = m.ReturnType.FullName,
                parameters = m.GetParameters().Select(p => new { name = p.Name, type = p.ParameterType.FullName }).ToArray(),
                isStatic = m.IsStatic,
            })
            .ToArray();
    }

    public object HookMethod(string typeName, string methodName, string mode)
    {
        var t = ResolveType(typeName);
        const BindingFlags flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static;
        var method = t.GetMethods(flags).FirstOrDefault(m => m.Name == methodName)
            ?? throw new InvalidOperationException($"Method {typeName}.{methodName} not found");

        // Force JIT compilation so the native code pointer is resolved and stable for detouring.
        RuntimeHelpers.PrepareMethod(method.MethodHandle);
        var ptr = method.MethodHandle.GetFunctionPointer();
        var id = $"clr-{Interlocked.Increment(ref _seq)}";
        _hooks[id] = new HookRecord(id, method, mode, DateTime.UtcNow);
        return new
        {
            hookId = id,
            type = t.FullName,
            method = method.Name,
            mode,
            functionPointer = $"0x{ptr.ToInt64():x}",
        };
    }

    public object Unhook(string hookId)
    {
        var removed = _hooks.TryRemove(hookId, out _);
        return new { hookId, removed };
    }
}
