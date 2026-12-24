using System.Globalization;
using System.Xml.Linq;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

public sealed class NodeAppFoxGlyphTests
{
    [Fact]
    public void Glyph_is_the_favicon_mark_in_a_unit_square()
    {
        var segments = NodeAppFoxGlyph.Segments;
        Assert.Equal(3, segments.Count(segment => segment.Kind == NodeAppFoxGlyph.Kind.Move));
        Assert.Equal(3, segments.Count(segment => segment.Kind == NodeAppFoxGlyph.Kind.Close));
        Assert.Equal(NodeAppFoxGlyph.Kind.Move, segments[0].Kind);
        Assert.Equal(NodeAppFoxGlyph.Kind.Close, segments[^1].Kind);
        foreach (var segment in segments)
            foreach (var value in new[] { segment.X, segment.Y, segment.X1, segment.Y1, segment.X2, segment.Y2 })
                Assert.InRange(value, 0, 1);
        // The favicon's first point, (411.24, 46.65), in its 552.17-unit viewBox at (148.41, 24.91).
        Assert.Equal((411.24 - 148.41) / 552.17, segments[0].X, 9);
        Assert.Equal((46.65 - 24.91) / 552.17, segments[0].Y, 9);
    }

    [Fact]
    public void Glyph_path_data_matches_the_favicon()
    {
        var svg = XDocument.Load(Path.Combine(VectorFixture.Repository(), "packages", "webui", "public", "favicon.svg")).Root!;
        var viewBox = svg.Attribute("viewBox")!.Value.Split(' ').Select(value => double.Parse(value, CultureInfo.InvariantCulture));
        Assert.Equal([NodeAppFoxGlyph.OriginX, NodeAppFoxGlyph.OriginY, NodeAppFoxGlyph.Side, NodeAppFoxGlyph.Side], viewBox);
        var path = Assert.Single(svg.Descendants(svg.Name.Namespace + "path"));
        Assert.Null(path.Attribute("transform"));
        Assert.Equal(NodeAppFoxGlyph.Parse(path.Attribute("d")!.Value), NodeAppFoxGlyph.Segments);
    }

    [Fact]
    public void Relative_commands_and_implicit_repeats_accumulate()
    {
        static double X(double value) => (value - 148.41) / 552.17;
        static double Y(double value) => (value - 24.91) / 552.17;
        var segments = NodeAppFoxGlyph.Parse("M200,100l10-5,1.5.5c1,1,2,2,3,3Zm-.5,1L300,300z");
        Assert.Equal(
            [
                new NodeAppFoxGlyph.Segment(NodeAppFoxGlyph.Kind.Move, X(200), Y(100)),
                new NodeAppFoxGlyph.Segment(NodeAppFoxGlyph.Kind.Line, X(210), Y(95)),
                new NodeAppFoxGlyph.Segment(NodeAppFoxGlyph.Kind.Line, X(211.5), Y(95.5)),
                new NodeAppFoxGlyph.Segment(NodeAppFoxGlyph.Kind.Curve, X(214.5), Y(98.5), X(212.5), Y(96.5), X(213.5), Y(97.5)),
                new NodeAppFoxGlyph.Segment(NodeAppFoxGlyph.Kind.Close, X(200), Y(100)),
                new NodeAppFoxGlyph.Segment(NodeAppFoxGlyph.Kind.Move, X(199.5), Y(101)),
                new NodeAppFoxGlyph.Segment(NodeAppFoxGlyph.Kind.Line, X(300), Y(300)),
                new NodeAppFoxGlyph.Segment(NodeAppFoxGlyph.Kind.Close, X(199.5), Y(101)),
            ],
            segments
        );
        Assert.Throws<FormatException>(() => NodeAppFoxGlyph.Parse("M1,1Z2,2"));
    }
}
